// 调用 Inno Setup 编译器生成 Setup.exe。
// 用 Node 拉起进程，避免 npm 脚本（cmd/GBK）处理不了中文安装路径的问题。
// 候选位置自动探测，也可用环境变量 ISCC 指定。
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const candidates = [
  process.env.ISCC,
  'D:\\杂物\\Inno Setup 7\\ISCC.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Inno Setup 7', 'ISCC.exe'),
  'C:\\Program Files (x86)\\Inno Setup 7\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 7\\ISCC.exe',
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
].filter(Boolean);

const iscc = candidates.find((p) => fs.existsSync(p));
if (!iscc) {
  console.error('未找到 ISCC.exe，请安装 Inno Setup 或用环境变量 ISCC 指定其路径');
  process.exit(1);
}
console.log('使用编译器:', iscc);

const r = spawnSync(iscc, [path.join(__dirname, '..', 'installer.iss')], {
  stdio: 'inherit',
  cwd: path.join(__dirname, '..'),
});
process.exit(r.status === null ? 1 : r.status);
