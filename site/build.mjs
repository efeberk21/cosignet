// Builds the static showcase from src/dashboard.html and a snapshot of the running signer (node site/build.mjs).
// index.html and mainpage.html = front door (/ and /mainpage), console.html = dashboard (/console), demo/ = snapshot data.
import { readFileSync, writeFileSync } from "node:fs";
const html = readFileSync("src/dashboard.html", "utf8");
const tag = '<script src="/demo-shim.js"></script>';
const page = html.replace("<script>", tag + "\n<script>");
for (const f of ["index", "mainpage", "console"]) writeFileSync(`site/${f}.html`, page); // / and /mainpage are the front door, /console the dashboard
const base = process.env.COSIGNET_URL ?? "http://127.0.0.1:4020";
writeFileSync("site/demo/status.json", JSON.stringify(await (await fetch(base + "/status")).json()));
for (const f of ["csv", "json"]) writeFileSync("site/demo/audit." + f, await (await fetch(base + "/audit?format=" + f)).text());
console.log("site built from", base);
