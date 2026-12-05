// One-shot model request from the desktop home, before the workspace host exists.
import { modelCard, parseChoice } from "./models.ts";
const value = process.argv[2] ? parseChoice(JSON.parse(process.argv[2])) : undefined;
try {
  console.log(JSON.stringify(await modelCard(value)));
} catch {
  process.exitCode = 1;
}
