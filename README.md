# Mutagen 同步面板

## 1. 准备环境

在本机安装 [Node.js](https://nodejs.org/) 18 或更高版本，下载并解压 [Mutagen](https://github.com/mutagen-io/mutagen/releases)。将 `mutagen`（Windows 下为 `mutagen.exe`）和 `mutagen-agents.tar.gz` 放在同一目录。

如需同步到服务器，先确保本机能通过 SSH 免密登录服务器。

## 2. 配置面板

[下载并解压面板](https://github.com/zqcformix/mutagen-panel/archive/refs/heads/main.zip)，进入项目目录。无需运行 `npm install`。

如果终端能运行 `mutagen version`，可直接启动。否则将 `config.example.json` 复制为 `config.json`，把 `mutagen` 字段改为可执行文件的完整路径，例如 `"D:/mutagen/mutagen.exe"`。

## 3. 启动

- **Windows** 双击 `mutagen-panel启动.bat`。
- **macOS / Linux** 在项目目录运行 `npm start`。

浏览器会自动打开面板，默认地址为 [http://127.0.0.1:7790](http://127.0.0.1:7790)。
