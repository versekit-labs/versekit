#!/usr/bin/env node
// 旧入口路径。已安装的旧版服务定义、启动脚本和中转单元仍指向这里；同进程转到新入口。
await import("./hifabu.mjs");
