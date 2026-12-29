import { createApp } from './app.js';

const { app, config } = createApp();

const server = app.listen(config.port, config.host, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const displayHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  console.log('');
  console.log('  NPM Auto Publisher 已启动');
  console.log(`  本地访问:   http://${displayHost}:${port}`);
  console.log(`  监听地址:   ${config.host}:${port}`);
  console.log(`  默认源:     ${config.defaultRegistry}`);
  console.log(`  数据目录:   ${config.dataDir}`);
  console.log(`  环境 Token: ${config.envToken ? '已配置（NPM_TOKEN）' : '未配置（可在页面填写或使用本机 npm 登录态）'}`);
  console.log('');
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${config.port} 已被占用，请设置 PORT 环境变量后重试。`);
  } else {
    console.error(`服务启动失败：${error.message}`);
  }
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在关闭服务…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
