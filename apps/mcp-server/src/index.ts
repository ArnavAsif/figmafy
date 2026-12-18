import { runCli } from './cli/main.js';
import { runStdioServer } from './server.js';

const code = await runCli(process.argv.slice(2));
if (code === null) {
  if (process.stdin.isTTY) {
    process.stderr.write(
      'Figmafy MCP server is waiting for an MCP client on stdin. Claude starts it for you; run "figmafy-mcp --help" for commands.\n',
    );
  }
  await runStdioServer();
} else {
  process.exitCode = code;
}
