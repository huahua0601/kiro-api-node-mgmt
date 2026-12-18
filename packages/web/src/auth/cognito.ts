import { CognitoAuth, CognitoAuthError, type AuthTokens, type SignInOutput } from 'amazon-cognito-identity-js';
import type { RuntimeConfig } from '../config';
import { toast } from '../lib/feedback';

/**
 * Cognito 用户池登录（amazon-cognito-identity-js v10）。
 * v10 用 CognitoAuth 取代了旧版的 CognitoUserPool / CognitoUser 回调接口：
 * signIn 默认走 SRP，后续挑战通过 nextStep + confirmSignIn 完成，
 * fetchAuthSession 在令牌临近过期时自动刷新。
 */

export const PRODUCT_NAME = 'Kiro 节点管理';

export interface SessionUser {
  email: string;
  username: string;
}

export interface Session {
  idToken: string;
  user: SessionUser;
}

/** 登录流程中需要用户继续完成的步骤 */
export type LoginStep =
  | { kind: 'done' }
  | { kind: 'newPassword'; missingAttributes: string[] }
  | { kind: 'totp' }
  | { kind: 'code'; medium: 'SMS' | 'EMAIL'; destination?: string }
  | { kind: 'totpSetup'; secret: string; uri: string };

/** 已知原因的登录失败；restart 表示需要回到输入邮箱密码的第一步 */
export class LoginError extends Error {
  readonly restart: boolean;

  constructor(message: string, restart = true) {
    super(message);
    this.name = 'LoginError';
    this.restart = restart;
  }
}

let auth: CognitoAuth | null = null;

export function initAuth(config: RuntimeConfig): CognitoAuth {
  auth = new CognitoAuth({
    userPoolId: config.userPoolId,
    clientId: config.userPoolClientId,
    region: config.region,
  });
  return auth;
}

export function getAuth(): CognitoAuth {
  if (!auth) throw new Error('Cognito 尚未初始化');
  return auth;
}

function userFromTokens(tokens: AuthTokens): SessionUser {
  const payload = tokens.idToken?.payload ?? tokens.accessToken.payload;
  const pick = (key: string): string | undefined => {
    const value = payload[key];
    return typeof value === 'string' && value ? value : undefined;
  };
  const username = pick('cognito:username') ?? pick('username') ?? pick('sub') ?? '';
  return { email: pick('email') ?? username, username };
}

/** 当前会话；令牌临近过期时会先刷新。没有会话（或刷新令牌已失效）时返回 null */
export async function currentSession(): Promise<Session | null> {
  const { tokens } = await getAuth().fetchAuthSession();
  if (!tokens?.idToken) return null;
  return { idToken: tokens.idToken.toString(), user: userFromTokens(tokens) };
}

export async function currentIdToken(): Promise<string | null> {
  return (await currentSession())?.idToken ?? null;
}

async function resolveStep(output: SignInOutput, email: string): Promise<LoginStep> {
  if (output.isSignedIn) return { kind: 'done' };
  const step = output.nextStep;
  switch (step.signInStep) {
    case 'DONE':
      return { kind: 'done' };
    case 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED':
      return { kind: 'newPassword', missingAttributes: step.missingAttributes ?? [] };
    case 'CONFIRM_SIGN_IN_WITH_TOTP_CODE':
      return { kind: 'totp' };
    case 'CONFIRM_SIGN_IN_WITH_SMS_CODE':
      return { kind: 'code', medium: 'SMS', destination: step.codeDeliveryDetails.destination };
    case 'CONFIRM_SIGN_IN_WITH_EMAIL_CODE':
      return { kind: 'code', medium: 'EMAIL', destination: step.codeDeliveryDetails.destination };
    case 'CONTINUE_SIGN_IN_WITH_MFA_SELECTION':
    case 'CONTINUE_SIGN_IN_WITH_MFA_SETUP_SELECTION':
      // 只支持身份验证器（TOTP）：可选时直接选它
      if (step.allowedMFATypes.includes('TOTP')) {
        return resolveStep(await getAuth().confirmSignIn({ challengeResponse: 'TOTP' }), email);
      }
      throw new LoginError(`该账号要求的多因素验证方式（${step.allowedMFATypes.join('、') || '未知'}）暂不支持，请联系管理员`);
    case 'CONTINUE_SIGN_IN_WITH_TOTP_SETUP':
      return {
        kind: 'totpSetup',
        secret: step.totpSetupDetails.sharedSecret,
        uri: step.totpSetupDetails.getSetupUri(PRODUCT_NAME, email).toString(),
      };
    case 'RESET_PASSWORD':
      throw new LoginError('该账号的密码需要重置，请联系管理员重新设置临时密码');
    case 'CONFIRM_SIGN_UP':
      throw new LoginError('该账号尚未确认，请联系管理员');
    default:
      throw new LoginError(`暂不支持的登录步骤：${step.signInStep}`);
  }
}

/** 邮箱 + 密码登录（SRP，密码不会发送给 Cognito） */
export async function startSignIn(email: string, password: string): Promise<LoginStep> {
  const client = getAuth();
  let output: SignInOutput;
  try {
    output = await client.signIn({ username: email, password });
  } catch (err) {
    if (!(err instanceof CognitoAuthError) || err.name !== 'UserAlreadyAuthenticatedException') throw err;
    // 本地残留了另一个会话：先退出再登录
    await client.signOut();
    output = await client.signIn({ username: email, password });
  }
  return resolveStep(output, email);
}

/** 回答上一步的挑战：新密码、验证码等 */
export async function answerChallenge(
  response: string,
  email: string,
  userAttributes?: Record<string, string>,
): Promise<LoginStep> {
  const output = await getAuth().confirmSignIn({
    challengeResponse: response,
    options: userAttributes && Object.keys(userAttributes).length > 0 ? { userAttributes } : undefined,
  });
  return resolveStep(output, email);
}

export async function signOut(): Promise<void> {
  await getAuth().signOut();
}

let expiring: Promise<void> | null = null;

/** 接口返回 401 或本地已无有效令牌：提示一次并退出登录（界面随 signedOut 事件回到登录页） */
export function expireSession(): void {
  if (expiring) return;
  toast().warning({ content: '登录已过期，请重新登录', key: 'session-expired' });
  expiring = getAuth()
    .signOut()
    .catch(() => undefined)
    .finally(() => {
      expiring = null;
    });
}

// ───────────────────────────── 两步验证（TOTP） ─────────────────────────────
// 用户池的 MFA 为“可选”，只支持身份验证器（TOTP）。已登录的管理员在这里自助开启或关闭。

/** 绑定身份验证器所需的信息 */
export interface TotpSetup {
  /** Base32 密钥，无法扫码时在身份验证器 App 里手动输入 */
  secret: string;
  /** otpauth:// 设置地址，也是二维码的内容 */
  uri: string;
}

/** 当前账号是否已开启两步验证（GetUser 返回的 MFA 设置里包含 TOTP） */
export async function fetchTotpEnabled(): Promise<boolean> {
  const { enabled, preferred } = await getAuth().fetchMFAPreference();
  return preferred === 'TOTP' || (enabled?.includes('TOTP') ?? false);
}

/**
 * 开始绑定身份验证器：Cognito 为当前账号生成一个新的密钥（AssociateSoftwareToken）。
 * 只用于尚未开启两步验证的账号；对已开启的账号重新生成密钥会影响现有的绑定。
 */
export async function startTotpSetup(accountName: string): Promise<TotpSetup> {
  const details = await getAuth().setUpTOTP();
  return {
    secret: details.sharedSecret,
    uri: details.getSetupUri(PRODUCT_NAME, accountName || undefined).toString(),
  };
}

/** 用身份验证器 App 显示的验证码确认绑定（VerifySoftwareToken）。这一步之后两步验证仍未开启 */
export async function verifyTotpSetup(code: string): Promise<void> {
  await getAuth().verifyTOTPSetup({ code });
}

/** 把身份验证器设为首选的两步验证方式（SetUserMFAPreference），之后每次登录都要输入验证码 */
export async function enableTotp(): Promise<void> {
  await getAuth().updateMFAPreference({ totp: 'PREFERRED' });
}

/** 关闭两步验证（SetUserMFAPreference），之后登录只需要密码 */
export async function disableTotp(): Promise<void> {
  await getAuth().updateMFAPreference({ totp: 'DISABLED' });
}

export interface AuthErrorInfo {
  message: string;
  /** 登录状态已失效，重新登录后才能继续 */
  relogin: boolean;
}

export type MfaErrorInfo = AuthErrorInfo;

/** 把两步验证设置过程中的错误转成中文提示 */
export function describeMfaError(err: unknown): MfaErrorInfo {
  if (!(err instanceof CognitoAuthError)) {
    return { message: `操作失败：${err instanceof Error ? err.message : String(err)}`, relogin: false };
  }
  const detail = err.message ?? '';
  switch (err.name) {
    // 本地已没有会话，或 Cognito 不再接受当前的令牌（已过期、已被吊销、账号被停用或删除等）
    case 'UserUnAuthenticatedException':
    case 'NotAuthorizedException':
    case 'TokenRevokedException':
    case 'RefreshTokenReuseException':
    case 'UserNotFoundException':
    case 'UserNotConfirmedException':
    case 'PasswordResetRequiredException':
      return { message: '登录状态已失效，请重新登录后再设置两步验证', relogin: true };
    // 绑定时验证码不对，Cognito 一般返回 EnableSoftwareTokenMFAException，不区分输错还是过期
    case 'CodeMismatchException':
    case 'EnableSoftwareTokenMFAException':
      return { message: '验证码不正确或已过期，请输入身份验证器 App 当前显示的 6 位验证码', relogin: false };
    case 'ExpiredCodeException':
      return { message: '验证码已过期或已被使用，请等身份验证器 App 显示下一个验证码后再试', relogin: false };
    case 'TooManyRequestsException':
    case 'TooManyFailedAttemptsException':
    case 'LimitExceededException':
      return { message: '尝试次数过多，请稍后再试', relogin: false };
    case 'SoftwareTokenMFANotFoundException':
      return { message: '用户池没有启用身份验证器（TOTP）方式的两步验证，请联系管理员', relogin: false };
    case 'InvalidParameterException':
      // 身份验证器还没绑定成功就去开启两步验证
      if (/delivery config/i.test(detail)) {
        return { message: '身份验证器还没有绑定成功，请关闭对话框后重新开始设置', relogin: false };
      }
      return { message: `操作失败：${detail || err.name}`, relogin: false };
    case 'NetworkError':
    case 'RequestTimeoutError':
      return { message: '网络错误，无法连接 Cognito，请检查网络后重试', relogin: false };
    default:
      return { message: `操作失败：${detail || err.name}`, relogin: false };
  }
}

const PASSWORD_POLICY_HINTS: Array<[RegExp, string]> = [
  [/not long enough/i, '长度不足'],
  [/uppercase/i, '需包含大写字母'],
  [/lowercase/i, '需包含小写字母'],
  [/numeric/i, '需包含数字'],
  [/symbol/i, '需包含符号'],
];

/** Cognito 拒绝新密码时的说明（InvalidPasswordException 的英文原因转成中文） */
function describeInvalidPassword(detail: string): string {
  const hints = PASSWORD_POLICY_HINTS.filter(([pattern]) => pattern.test(detail)).map(([, text]) => text);
  return `新密码不符合密码策略：${hints.length > 0 ? hints.join('、') : detail}`;
}

// ───────────────────────────── 修改密码 ─────────────────────────────

/** 用户池的密码策略（与 packages/infra 里用户池的 passwordPolicy 保持一致） */
export const PASSWORD_POLICY_TEXT = '至少 12 位，需同时包含大写字母、小写字母和数字。';

/** 新密码不符合密码策略时返回原因；符合时返回 undefined。最终以 Cognito 的校验为准 */
export function passwordPolicyViolation(password: string): string | undefined {
  if (/^\s|\s$/.test(password)) return '新密码的开头和结尾不能是空格';
  if (password.length > 256) return '新密码不能超过 256 位';
  const missing: string[] = [];
  if (password.length < 12) missing.push('至少 12 位');
  if (!/[A-Z]/.test(password)) missing.push('包含大写字母');
  if (!/[a-z]/.test(password)) missing.push('包含小写字母');
  if (!/\d/.test(password)) missing.push('包含数字');
  return missing.length > 0 ? `新密码需要${missing.join('、')}` : undefined;
}

/**
 * 修改当前登录账号的密码（ChangePassword）。需要提供当前密码；
 * 修改后本设备保持登录，其他设备上已有的登录也不会被退出。
 */
export async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
  await getAuth().updatePassword({ oldPassword, newPassword });
}

export interface PasswordErrorInfo extends AuthErrorInfo {
  /** 错误出在哪个输入框；为空表示与具体输入无关 */
  field?: 'oldPassword' | 'newPassword';
}

/** 把修改密码过程中的错误转成中文提示 */
export function describePasswordError(err: unknown): PasswordErrorInfo {
  if (!(err instanceof CognitoAuthError)) {
    return { message: `修改失败：${err instanceof Error ? err.message : String(err)}`, relogin: false };
  }
  const detail = err.message ?? '';
  switch (err.name) {
    case 'NotAuthorizedException':
      // 当前密码不对和令牌失效都是 NotAuthorizedException，靠原因区分
      if (/incorrect username or password/i.test(detail)) {
        return { message: '当前密码不正确', relogin: false, field: 'oldPassword' };
      }
      if (/attempts exceeded/i.test(detail)) return { message: '密码错误次数过多，请稍后再试', relogin: false };
      return { message: '登录状态已失效，请重新登录后再修改密码', relogin: true };
    case 'UserUnAuthenticatedException':
    case 'TokenRevokedException':
    case 'RefreshTokenReuseException':
    case 'UserNotFoundException':
    case 'UserNotConfirmedException':
    case 'PasswordResetRequiredException':
      return { message: '登录状态已失效，请重新登录后再修改密码', relogin: true };
    case 'InvalidPasswordException':
      return { message: describeInvalidPassword(detail), relogin: false, field: 'newPassword' };
    case 'PasswordHistoryPolicyViolationException':
      return { message: '新密码不能与最近使用过的密码相同', relogin: false, field: 'newPassword' };
    case 'InvalidParameterException':
      // Cognito 不接受以空白字符开头或结尾的密码，也不接受超长的密码；报错里带着是哪个参数
      if (/previousPassword/.test(detail)) return { message: '当前密码不正确', relogin: false, field: 'oldPassword' };
      if (/proposedPassword/.test(detail)) {
        return { message: '新密码的格式不被接受：开头和结尾不能是空格，长度不能超过 256 位', relogin: false, field: 'newPassword' };
      }
      return { message: `修改失败：${detail || err.name}`, relogin: false };
    case 'TooManyRequestsException':
    case 'TooManyFailedAttemptsException':
    case 'LimitExceededException':
      // Cognito 限制每个账号修改密码的次数（输错当前密码也计入），超出后要等一段时间
      return { message: '修改密码的尝试次数过多，请过一段时间再试', relogin: false };
    case 'NetworkError':
    case 'RequestTimeoutError':
      return { message: '网络错误，无法连接 Cognito，请检查网络后重试', relogin: false };
    default:
      return { message: `修改失败：${detail || err.name}`, relogin: false };
  }
}

/** 把登录过程中的错误转成中文提示 */
export function describeLoginError(err: unknown): { message: string; restart: boolean } {
  if (err instanceof LoginError) return { message: err.message, restart: err.restart };
  if (!(err instanceof CognitoAuthError)) {
    return { message: `登录失败：${err instanceof Error ? err.message : String(err)}`, restart: false };
  }
  const detail = err.message ?? '';
  switch (err.name) {
    case 'NotAuthorizedException':
      if (/attempts exceeded/i.test(detail)) return { message: '密码错误次数过多，请稍后再试', restart: false };
      if (/disabled/i.test(detail)) return { message: '该账号已被停用，请联系管理员', restart: false };
      if (/temporary password has expired/i.test(detail)) {
        return { message: '临时密码已过期，请联系管理员重新发放', restart: true };
      }
      if (/session/i.test(detail)) return { message: '登录会话已过期，请重新登录', restart: true };
      if (/incorrect username or password/i.test(detail)) return { message: '邮箱或密码不正确', restart: false };
      return { message: `认证失败：${detail}`, restart: false };
    case 'UserNotFoundException':
      return { message: '用户不存在', restart: false };
    case 'TooManyRequestsException':
    case 'TooManyFailedAttemptsException':
    case 'LimitExceededException':
      return { message: '尝试次数过多，请稍后再试', restart: false };
    case 'CodeMismatchException':
    case 'EnableSoftwareTokenMFAException':
      return { message: '验证码不正确', restart: false };
    case 'ExpiredCodeException':
      return { message: '验证码已过期或已被使用，请等待下一个验证码', restart: false };
    case 'InvalidPasswordException':
      return { message: describeInvalidPassword(detail), restart: false };
    case 'PasswordHistoryPolicyViolationException':
      return { message: '新密码不能与最近使用过的密码相同', restart: false };
    case 'SignInException':
    case 'SignInRestartRequiredException':
      return { message: '登录会话已失效，请重新登录', restart: true };
    case 'NetworkError':
    case 'RequestTimeoutError':
      return { message: '网络错误，无法连接 Cognito，请检查网络后重试', restart: false };
    default:
      return { message: `登录失败：${detail || err.name}`, restart: false };
  }
}
