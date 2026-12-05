import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
// Explicit non-production providers for exercising Pi selection without a login.
export async function modelFixture(user, baseUrl = "http://127.0.0.1:1/v1") {
  const pi = join(user, "pi");
  await mkdir(pi, { recursive: true });
  const providers = Object.fromEntries(
    ["studio", "workshop"].map((p, i) => [
      p,
      {
        api: "openai-completions",
        baseUrl,
        apiKey: "test-only",
        models: [{ id: i ? "model-b" : "model-a" }],
      },
    ]),
  );
  await writeFile(join(pi, "models.json"), JSON.stringify({ providers }));
  await writeFile(
    join(pi, "settings.json"),
    JSON.stringify({ defaultProvider: "studio", defaultModel: "model-a", quietStartup: true }),
  );
  return pi;
}
