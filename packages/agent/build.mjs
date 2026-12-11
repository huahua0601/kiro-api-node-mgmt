// 把节点代理打包成单个 JS 文件（dist/agent.js），并生成版本信息（dist/agent.json）。
// 版本号 = package.json 版本 + 源码内容哈希：内容不变则版本不变，节点据此判断是否需要自更新。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const outdir = join(root, 'dist');
mkdirSync(outdir, { recursive: true });

async function bundle(version) {
  const result = await build({
    entryPoints: [join(root, 'src/main.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    write: false,
    legalComments: 'none',
    define: { __AGENT_VERSION__: JSON.stringify(version) },
  });
  return Buffer.from(result.outputFiles[0].contents);
}

// 先用占位版本打包一次求内容哈希，再把哈希写进版本号重新打包
const probe = await bundle('0.0.0+probe');
const buildId = createHash('sha256').update(probe).digest('hex').slice(0, 10);
const version = `${pkg.version}+${buildId}`;
const output = await bundle(version);
writeFileSync(join(outdir, 'agent.js'), output, { mode: 0o755 });
// 产物是 CommonJS；本包声明了 "type": "module"，在 dist 下单独声明以便本地直接运行
writeFileSync(join(outdir, 'package.json'), '{ "type": "commonjs" }\n');
const sha256 = createHash('sha256').update(output).digest('hex');
writeFileSync(join(outdir, 'agent.json'), `${JSON.stringify({ version, sha256, size: output.length }, null, 2)}\n`);
console.log(`agent ${version} (${output.length} bytes, sha256 ${sha256.slice(0, 12)}…)`);
