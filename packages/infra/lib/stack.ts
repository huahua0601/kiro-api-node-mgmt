import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpIamAuthorizer, HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const APP_PORT = 3000;

export interface KiroNodeMgmtStackProps extends cdk.StackProps {
  /** 节点与出口所在的可用区；不填则取区域的前两个。us-east-1 不能包含 use1-az3（CloudFront VPC origin 不支持） */
  availabilityZones?: string[];
  /** 统一出口的自定义域名及其 ACM 证书（证书必须在 us-east-1） */
  entryDomainName?: string;
  entryCertificateArn?: string;
  /** 允许用 GitHub Actions 推送镜像的仓库（owner/repo）；填写后创建对应的 OIDC 角色 */
  githubRepo?: string;
  /** 账号里已有 GitHub OIDC 身份提供商时填写其 ARN，否则新建 */
  githubOidcProviderArn?: string;
}

/**
 * 整套系统的基础设施：
 * - 网络：专用 VPC，节点在公有子网（各自公网 IP 出站），内部 ALB 在隔离子网
 * - 统一出口：CloudFront → VPC origin → 内部 ALB → 节点（目标组成员由控制面维护）
 * - 控制面：Cognito + API Gateway HTTP API + Lambda + DynamoDB，每分钟一次的巡检
 * - 管理台：S3 + CloudFront
 * - 节点运行所需：ECR 镜像仓库、实例角色、代理安装包、容器日志组
 */
export class KiroNodeMgmtStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: KiroNodeMgmtStackProps = {}) {
    super(scope, id, props);

    // ───────────────────────────── 网络 ─────────────────────────────
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/16'),
      ...(props.availabilityZones?.length ? { availabilityZones: props.availabilityZones } : { maxAzs: 2 }),
      natGateways: 0,
      subnetConfiguration: [
        { name: 'node', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: true },
        { name: 'entry', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const albSecurityGroup = new ec2.SecurityGroup(this, 'EntryAlbSecurityGroup', {
      vpc,
      description: 'Internal ALB behind the CloudFront entry',
      allowAllOutbound: false,
    });
    const nodeSecurityGroup = new ec2.SecurityGroup(this, 'NodeSecurityGroup', {
      vpc,
      description: 'AIClient2API nodes',
      allowAllOutbound: true,
    });
    nodeSecurityGroup.addIngressRule(albSecurityGroup, ec2.Port.tcp(APP_PORT), 'Inference traffic from the entry ALB');
    albSecurityGroup.addEgressRule(nodeSecurityGroup, ec2.Port.tcp(APP_PORT), 'Forward to nodes');
    // CloudFront 通过 VPC origin 私有连接访问 ALB；只放行 CloudFront 的源站网段
    const cloudFrontOriginFacing = ec2.PrefixList.fromLookup(this, 'CloudFrontOriginFacing', {
      prefixListName: 'com.amazonaws.global.cloudfront.origin-facing',
    });
    albSecurityGroup.addIngressRule(
      ec2.Peer.prefixList(cloudFrontOriginFacing.prefixListId),
      ec2.Port.tcp(80),
      'CloudFront VPC origin',
    );

    // ───────────────────────────── 统一出口：内部 ALB ─────────────────────────────
    const alb = new elbv2.ApplicationLoadBalancer(this, 'EntryAlb', {
      vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroup: albSecurityGroup,
      // 略大于 CloudFront 的源站响应超时（120 秒）
      idleTimeout: cdk.Duration.seconds(125),
    });

    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'NodeTargetGroup', {
      vpc,
      targetType: elbv2.TargetType.INSTANCE,
      protocol: elbv2.ApplicationProtocol.HTTP,
      port: APP_PORT,
      healthCheck: {
        path: '/health',
        interval: cdk.Duration.seconds(10),
        timeout: cdk.Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 2,
        healthyHttpCodes: '200',
      },
      // 初始值；之后由控制面按“摘流等待时间”设置同步
      deregistrationDelay: cdk.Duration.seconds(300),
      loadBalancingAlgorithmType: elbv2.TargetGroupLoadBalancingAlgorithmType.LEAST_OUTSTANDING_REQUESTS,
    });

    const listener = alb.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: false,
      defaultAction: elbv2.ListenerAction.fixedResponse(404, {
        contentType: 'application/json',
        messageBody: JSON.stringify({ error: { message: 'Not found', type: 'not_found' } }),
      }),
    });
    // AIClient2API 用 URL 解析器处理请求路径，会把 /v1/../api/login 规整成 /api/login。
    // 仅按前缀放行有被这类路径绕过的风险，所以含 “..” 的路径一律拒绝。
    // （ALB 的路径条件不能写 “%”，编码形式的点号由 CloudFront 边缘函数拦截。）
    listener.addAction('RejectDotSegments', {
      priority: 1,
      conditions: [elbv2.ListenerCondition.pathPatterns(['*..*'])],
      action: elbv2.ListenerAction.fixedResponse(404, {
        contentType: 'application/json',
        messageBody: JSON.stringify({ error: { message: 'Not found', type: 'not_found' } }),
      }),
    });
    // 只放行推理路径；管理接口（/api/*）、原生界面和 /provider_health 都不对外
    listener.addAction('Inference', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/v1/*', '/v1beta/*', '/claude-kiro-oauth/*'])],
      action: elbv2.ListenerAction.forward([targetGroup]),
    });

    // ───────────────────────────── 统一出口：CloudFront ─────────────────────────────
    // 边缘侧的路径检查：只接受推理路径，拒绝任何可能被规整到其他路径的写法（与 ALB 规则互为备份）
    const entryGuard = new cloudfront.Function(this, 'EntryGuardFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Allow only inference paths on the unified entry; answer CORS preflights',
      code: cloudfront.FunctionCode.fromFile({ filePath: join(here, 'entry-guard.js') }),
    });

    // 节点（AIClient2API）自己会返回跨域响应头；这里补上没有到达节点的响应（ALB 的 502/503、
    // CloudFront 的 504），否则浏览器里的调用方（如管理台的 Playground）看不到真实的状态码
    const entryCorsPolicy = new cloudfront.ResponseHeadersPolicy(this, 'EntryCorsPolicy', {
      comment: `${id}: CORS headers for responses that never reached a node`,
      corsBehavior: {
        accessControlAllowOrigins: ['*'],
        accessControlAllowHeaders: ['*'],
        accessControlAllowMethods: ['ALL'],
        accessControlAllowCredentials: false,
        originOverride: false,
      },
    });

    const entryDistribution = new cloudfront.Distribution(this, 'EntryDistribution', {
      comment: `${id} unified API entry`,
      defaultBehavior: {
        origin: origins.VpcOrigin.withApplicationLoadBalancer(alb, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          httpPort: 80,
          // 默认配额允许的上限：120 秒内没有首字节或两段输出间隔超过 120 秒会返回 504
          readTimeout: cdk.Duration.seconds(120),
          keepaliveTimeout: cdk.Duration.seconds(60),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // 转发全部请求头（含 Authorization / x-api-key）、查询串
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
        responseHeadersPolicy: entryCorsPolicy,
        compress: false,
        functionAssociations: [{ function: entryGuard, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      httpVersion: cloudfront.HttpVersion.HTTP2,
      ...(props.entryDomainName && props.entryCertificateArn
        ? {
            domainNames: [props.entryDomainName],
            certificate: acm.Certificate.fromCertificateArn(this, 'EntryCertificate', props.entryCertificateArn),
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
          }
        : {}),
    });
    const entryUrl = `https://${props.entryDomainName ?? entryDistribution.distributionDomainName}`;

    // ───────────────────────────── 数据 ─────────────────────────────
    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    table.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    const secretsKey = new kms.Key(this, 'SecretsKey', {
      description: `${id}: encrypts Kiro credentials at rest`,
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const secretsTable = new dynamodb.Table(this, 'SecretsTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: secretsKey,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ───────────────────────────── 节点运行所需资源 ─────────────────────────────
    const repository = new ecr.Repository(this, 'ImageRepository', {
      imageScanOnPush: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    const artifactsBucket = new s3.Bucket(this, 'ArtifactsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // 镜像构建的日志与状态文件
      lifecycleRules: [{ id: 'ExpireBuildLogs', prefix: 'builds/', expiration: cdk.Duration.days(30) }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const containerLogGroup = new logs.LogGroup(this, 'ContainerLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // 告警邮箱在管理台“设置”里填写，由控制面维护订阅
    const alertTopic = new sns.Topic(this, 'AlertTopic', { displayName: 'Kiro node management alerts' });

    const nodeRole = new iam.Role(this, 'NodeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Instance role of AIClient2API nodes',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    repository.grantPull(nodeRole);
    artifactsBucket.grantRead(nodeRole, 'agent/*');
    nodeRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [containerLogGroup.logGroupArn, `${containerLogGroup.logGroupArn}:*`],
      }),
    );
    const nodeInstanceProfile = new iam.InstanceProfile(this, 'NodeInstanceProfile', { role: nodeRole });

    // ───────────────────────────── 镜像构建机 ─────────────────────────────
    // 在管理台发起构建时临时启动、构建完自行终止的 EC2。它只能推送镜像、写自己的日志，
    // 不能调用控制面接口，也没有入站访问。
    const builderSecurityGroup = new ec2.SecurityGroup(this, 'BuilderSecurityGroup', {
      vpc,
      description: 'Temporary image build instances (no inbound access)',
      allowAllOutbound: true,
    });
    const builderRole = new iam.Role(this, 'BuilderRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Instance role of temporary AIClient2API image build instances',
    });
    repository.grantPullPush(builderRole);
    builderRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['ecr:DescribeImages'], resources: [repository.repositoryArn] }),
    );
    artifactsBucket.grantPut(builderRole, 'builds/*');
    const builderInstanceProfile = new iam.InstanceProfile(this, 'BuilderInstanceProfile', { role: builderRole });

    // ───────────────────────────── 登录 ─────────────────────────────
    const userPool = new cognito.UserPool(this, 'UserPool', {
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
        tempPasswordValidity: cdk.Duration.days(7),
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      userInvitation: {
        emailSubject: 'Kiro 节点管理：管理员账号',
        emailBody: '你的登录邮箱是 {username}，临时密码是 {####}。首次登录后需要设置新密码。',
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const userPoolClient = userPool.addClient('WebClient', {
      generateSecret: false,
      // adminUserPassword 供运维脚本用 IAM 身份换取令牌（AdminInitiateAuth），浏览器端只用 SRP
      authFlows: { userSrp: true, adminUserPassword: true },
      idTokenValidity: cdk.Duration.hours(1),
      accessTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(30),
      preventUserExistenceErrors: true,
    });

    // ───────────────────────────── 管理台静态站点 ─────────────────────────────
    const webBucket = new s3.Bucket(this, 'WebBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const webDistribution = new cloudfront.Distribution(this, 'WebDistribution', {
      comment: `${id} admin console`,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
      },
      // 单页应用：未知路径回退到 index.html
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: '/index.html', ttl: cdk.Duration.seconds(0) },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html', ttl: cdk.Duration.seconds(0) },
      ],
    });
    const adminUrl = `https://${webDistribution.distributionDomainName}`;

    // ───────────────────────────── API 与 Lambda ─────────────────────────────
    const api = new apigwv2.HttpApi(this, 'Api', {
      description: `${id} control plane API`,
      corsPreflight: {
        allowOrigins: [adminUrl, 'http://localhost:5173'],
        allowMethods: [apigwv2.CorsHttpMethod.ANY],
        allowHeaders: ['authorization', 'content-type'],
        maxAge: cdk.Duration.hours(1),
      },
    });
    const apiEndpoint = `https://${api.apiId}.execute-api.${this.region}.amazonaws.com`;

    const agentManifestPath = join(repoRoot, 'packages', 'agent', 'dist', 'agent.json');
    if (!existsSync(agentManifestPath)) {
      throw new Error('packages/agent/dist/agent.json 不存在，请先运行 npm run build');
    }
    const agentManifest = JSON.parse(readFileSync(agentManifestPath, 'utf8')) as { version: string; sha256: string };

    const environment: Record<string, string> = {
      STACK_NAME: this.stackName,
      TABLE_NAME: table.tableName,
      SECRETS_TABLE_NAME: secretsTable.tableName,
      NODE_SUBNET_IDS: vpc.publicSubnets.map((subnet) => subnet.subnetId).join(','),
      NODE_SECURITY_GROUP_ID: nodeSecurityGroup.securityGroupId,
      NODE_INSTANCE_PROFILE_ARN: nodeInstanceProfile.instanceProfileArn,
      NODE_ROLE_NAME: nodeRole.roleName,
      BUILDER_SECURITY_GROUP_ID: builderSecurityGroup.securityGroupId,
      BUILDER_INSTANCE_PROFILE_ARN: builderInstanceProfile.instanceProfileArn,
      TARGET_GROUP_ARN: targetGroup.targetGroupArn,
      ECR_REPOSITORY_NAME: repository.repositoryName,
      ECR_REPOSITORY_URI: repository.repositoryUri,
      ARTIFACTS_BUCKET: artifactsBucket.bucketName,
      AGENT_KEY: 'agent/agent.js',
      AGENT_VERSION: agentManifest.version,
      AGENT_SHA256: agentManifest.sha256,
      API_ENDPOINT: apiEndpoint,
      ENTRY_URL: entryUrl,
      CONTAINER_LOG_GROUP: containerLogGroup.logGroupName,
      ALERT_TOPIC_ARN: alertTopic.topicArn,
      NODE_OPTIONS: '--enable-source-maps',
    };

    const makeFunction = (name: string, entry: string, timeout: cdk.Duration, description: string) => {
      const fn = new NodejsFunction(this, name, {
        entry: join(repoRoot, 'packages', 'api', 'src', entry),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 512,
        timeout,
        description,
        environment,
        projectRoot: repoRoot,
        depsLockFilePath: join(repoRoot, 'package-lock.json'),
        bundling: { sourceMap: true, minify: false, target: 'node22' },
        logGroup: new logs.LogGroup(this, `${name}Logs`, {
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      });
      return fn;
    };
    const adminFn = makeFunction('AdminFunction', 'admin.ts', cdk.Duration.seconds(29), 'Admin API (/admin/*)');
    const agentFn = makeFunction('AgentFunction', 'agent.ts', cdk.Duration.seconds(29), 'Node agent sync (/agent/*)');
    const monitorFn = makeFunction('MonitorFunction', 'monitor.ts', cdk.Duration.seconds(90), 'Periodic reconciler');

    // 三个函数共用同一套控制面逻辑（节点操作可由任意一方推进），因此共用一份权限
    const controlPlanePolicy = new iam.ManagedPolicy(this, 'ControlPlanePolicy', {
      statements: [
        new iam.PolicyStatement({
          sid: 'Ec2Read',
          actions: [
            'ec2:DescribeInstances',
            'ec2:DescribeInstanceTypes',
            'ec2:DescribeInstanceTypeOfferings',
            'ec2:DescribeSubnets',
            'ec2:DescribeImages',
          ],
          resources: ['*'],
        }),
        new iam.PolicyStatement({ sid: 'Ec2Launch', actions: ['ec2:RunInstances'], resources: ['*'] }),
        new iam.PolicyStatement({
          sid: 'Ec2TagOnLaunch',
          actions: ['ec2:CreateTags'],
          resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:*/*`],
          conditions: { StringEquals: { 'ec2:CreateAction': 'RunInstances' } },
        }),
        new iam.PolicyStatement({
          sid: 'Ec2ManageOwnNodes',
          actions: [
            'ec2:StartInstances',
            'ec2:StopInstances',
            'ec2:RebootInstances',
            'ec2:TerminateInstances',
            'ec2:ModifyInstanceAttribute',
          ],
          resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:instance/*`],
          conditions: { StringEquals: { 'ec2:ResourceTag/kiro-mgmt:stack': this.stackName } },
        }),
        new iam.PolicyStatement({
          sid: 'PassInstanceRoles',
          actions: ['iam:PassRole'],
          resources: [nodeRole.roleArn, builderRole.roleArn],
        }),
        new iam.PolicyStatement({
          sid: 'ResolveAmi',
          actions: ['ssm:GetParameters'],
          resources: [`arn:${this.partition}:ssm:${this.region}::parameter/aws/service/ami-amazon-linux-latest/*`],
        }),
        new iam.PolicyStatement({
          sid: 'EntryTargets',
          actions: [
            'elasticloadbalancing:RegisterTargets',
            'elasticloadbalancing:DeregisterTargets',
            'elasticloadbalancing:ModifyTargetGroupAttributes',
          ],
          resources: [targetGroup.targetGroupArn],
        }),
        new iam.PolicyStatement({
          sid: 'EntryTargetHealth',
          actions: ['elasticloadbalancing:DescribeTargetHealth'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'Images',
          // PutImage：把各架构单独构建的镜像合并成多架构镜像并打标签；BatchDeleteImage：清理构建失败留下的单架构镜像
          actions: [
            'ecr:DescribeImages',
            'ecr:BatchGetImage',
            'ecr:GetDownloadUrlForLayer',
            'ecr:PutImage',
            'ecr:BatchDeleteImage',
          ],
          resources: [repository.repositoryArn],
        }),
        new iam.PolicyStatement({
          sid: 'ContainerLogs',
          actions: ['logs:GetLogEvents', 'logs:FilterLogEvents'],
          resources: [containerLogGroup.logGroupArn, `${containerLogGroup.logGroupArn}:*`],
        }),
        new iam.PolicyStatement({
          sid: 'Alerts',
          actions: ['sns:Publish', 'sns:Subscribe', 'sns:Unsubscribe', 'sns:ListSubscriptionsByTopic'],
          resources: [alertTopic.topicArn],
        }),
        new iam.PolicyStatement({
          sid: 'AgentBundle',
          actions: ['s3:GetObject'],
          resources: [artifactsBucket.arnForObjects('agent/*')],
        }),
        new iam.PolicyStatement({
          sid: 'BuildReports',
          actions: ['s3:GetObject'],
          resources: [artifactsBucket.arnForObjects('builds/*')],
        }),
      ],
    });
    for (const fn of [adminFn, agentFn, monitorFn]) {
      fn.role!.addManagedPolicy(controlPlanePolicy);
      table.grantReadWriteData(fn);
      secretsTable.grantReadWriteData(fn);
    }

    api.addRoutes({
      path: '/admin/{proxy+}',
      methods: [
        apigwv2.HttpMethod.GET,
        apigwv2.HttpMethod.POST,
        apigwv2.HttpMethod.PUT,
        apigwv2.HttpMethod.PATCH,
        apigwv2.HttpMethod.DELETE,
      ],
      integration: new HttpLambdaIntegration('AdminIntegration', adminFn),
      authorizer: new HttpUserPoolAuthorizer('AdminAuthorizer', userPool, { userPoolClients: [userPoolClient] }),
    });
    api.addRoutes({
      path: '/agent/sync',
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration('AgentIntegration', agentFn),
      authorizer: new HttpIamAuthorizer(),
    });
    // 节点只能调用自己的同步接口；实例 ID 由控制面从签名身份中取得
    nodeRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['execute-api:Invoke'],
        resources: [`arn:${this.partition}:execute-api:${this.region}:${this.account}:${api.apiId}/*/POST/agent/sync`],
      }),
    );

    new events.Rule(this, 'MonitorSchedule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(1)),
      targets: [new targets.LambdaFunction(monitorFn, { retryAttempts: 0 })],
    });

    // ───────────────────────────── 发布：节点代理与管理台 ─────────────────────────────
    new s3deploy.BucketDeployment(this, 'AgentDeployment', {
      destinationBucket: artifactsBucket,
      destinationKeyPrefix: 'agent',
      sources: [s3deploy.Source.asset(join(repoRoot, 'packages', 'agent', 'dist'))],
      prune: false,
    });

    const webDist = join(repoRoot, 'packages', 'web', 'dist');
    if (!existsSync(webDist)) {
      throw new Error('packages/web/dist 不存在，请先运行 npm run build');
    }
    new s3deploy.BucketDeployment(this, 'WebDeployment', {
      destinationBucket: webBucket,
      sources: [
        s3deploy.Source.asset(webDist),
        s3deploy.Source.jsonData('config.json', {
          apiUrl: apiEndpoint,
          region: this.region,
          userPoolId: userPool.userPoolId,
          userPoolClientId: userPoolClient.userPoolClientId,
          entryUrl,
        }),
      ],
      cacheControl: [s3deploy.CacheControl.noCache()],
      distribution: webDistribution,
      distributionPaths: ['/*'],
    });

    // ───────────────────────────── 可选：GitHub Actions 推送镜像 ─────────────────────────────
    if (props.githubRepo) {
      const providerArn =
        props.githubOidcProviderArn ??
        new iam.OpenIdConnectProvider(this, 'GithubOidcProvider', {
          url: 'https://token.actions.githubusercontent.com',
          clientIds: ['sts.amazonaws.com'],
        }).openIdConnectProviderArn;
      const publishRole = new iam.Role(this, 'GithubPublishRole', {
        description: `Lets GitHub Actions in ${props.githubRepo} push images to ECR`,
        assumedBy: new iam.WebIdentityPrincipal(providerArn, {
          StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com' },
          StringLike: { 'token.actions.githubusercontent.com:sub': `repo:${props.githubRepo}:*` },
        }),
        maxSessionDuration: cdk.Duration.hours(1),
      });
      repository.grantPullPush(publishRole);
      new cdk.CfnOutput(this, 'GithubPublishRoleArn', {
        value: publishRole.roleArn,
        description: 'GitHub Actions 推送镜像时扮演的角色',
      });
    }

    // ───────────────────────────── 输出 ─────────────────────────────
    new cdk.CfnOutput(this, 'AdminUrl', { value: adminUrl, description: '管理台地址' });
    new cdk.CfnOutput(this, 'EntryUrl', { value: entryUrl, description: '统一出口地址（推理 API）' });
    new cdk.CfnOutput(this, 'EntryDistributionDomain', {
      value: entryDistribution.distributionDomainName,
      description: '统一出口的 CloudFront 域名（使用自定义域名时把它设为 CNAME 目标）',
    });
    new cdk.CfnOutput(this, 'ApiUrl', { value: apiEndpoint, description: '控制面 API 地址' });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'EcrRepositoryUri', { value: repository.repositoryUri, description: '镜像仓库地址' });
    new cdk.CfnOutput(this, 'ArtifactsBucketName', { value: artifactsBucket.bucketName });
    new cdk.CfnOutput(this, 'ContainerLogGroupName', { value: containerLogGroup.logGroupName });
    new cdk.CfnOutput(this, 'AlertTopicArn', { value: alertTopic.topicArn });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
  }
}
