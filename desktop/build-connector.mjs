import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const version = require('supergateway/package.json').version;
const output = fileURLToPath(new URL('../dist/DesktopReachConnector.mjs', import.meta.url));

await build({
  entryPoints: [fileURLToPath(new URL('../src/paired-stdio.mjs', import.meta.url))],
  outfile: output,
  bundle: true,
  platform: 'node',
  target: 'node22.12',
  format: 'esm',
  legalComments: 'eof',
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  plugins: [{
    name: 'inline-supergateway-version',
    setup(builder) {
      // 将版本号写进单文件，让上游运行时可以在独立目录启动。
      builder.onLoad({ filter: /[\\/]supergateway[\\/]dist[\\/]lib[\\/]getVersion\.js$/ }, () => ({
        contents: 'export const getVersion = () => ' + JSON.stringify(version) + ';',
      }));
    },
  }],
});
console.log('独立 MCP 连接器已生成 ' + output);
