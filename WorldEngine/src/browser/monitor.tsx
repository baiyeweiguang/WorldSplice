import "./gbuffer-view.css";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Monitor } from "./ui/Monitor.tsx";
import "./style.css";
const root = createRoot(document.getElementById("root")!);
flushSync(() => root.render(<Monitor />));
await import("./gbuffer-view.ts");
