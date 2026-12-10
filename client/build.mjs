// Client bundle: Bun.build with the Tailwind CSS plugin.
// Output: client/dist/{index.html,main.js,main.css}
import tailwind from "bun-plugin-tailwind";
import { copyFileSync } from "node:fs";

const result = await Bun.build({
  entrypoints: ["./client/src/main.tsx"],
  outdir: "./client/dist",
  naming: "main.[ext]",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [tailwind],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
copyFileSync("./client/index.html", "./client/dist/index.html");
console.log("client built -> client/dist");
