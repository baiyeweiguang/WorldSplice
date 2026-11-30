import { once } from "node:events";
import { parseArgs } from "node:util";
import { createMockServer } from "../renderer/mock.ts";
import { positiveInteger, runCli } from "./files.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { port: { type: "string", default: "8787" }, help: { type: "boolean" } } });
  if (values.help) {
    console.log("Usage: npm run mock -- [--port 8787]");
    return;
  }
  const port = positiveInteger(values.port, "--port");
  const server = createMockServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  console.log(`Mock renderer at http://127.0.0.1:${port}`);
});
