const path = require("node:path");

// 自动部署引擎启动时带 DIL_CURRENT：cwd 指向 current/<svc> 软链，附件放在跨 release 的目录。
const current = process.env.DIL_CURRENT;
const cwdOf = (service) => (current ? path.posix.join(current, service) : __dirname);
const apiEnv = current
  ? { ATTACHMENT_STORAGE_PATH: path.posix.join(path.posix.dirname(current), "artifacts", "attachments") }
  : {};

module.exports = {
  apps: [
    { name: "dilee-api", env: apiEnv, cwd: cwdOf("api"), script: "./scripts/pm2-api-start.sh", interpreter: "/bin/bash", autorestart: true, watch: false },
    { name: "dilee-web", cwd: cwdOf("web"), script: "./scripts/pm2-web-start.sh", interpreter: "/bin/bash", autorestart: true, watch: false },
  ],
};
