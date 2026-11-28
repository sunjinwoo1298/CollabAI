import path from "path";
import dotenv from "dotenv";

// Several modules read process.env as soon as they are imported, so this file
// must be the first import of the server entry point.
// Same precedence as Next.js: variables already set win, then .env.local, then .env.
const rootDir = path.resolve(__dirname, "../..");

dotenv.config({
  path: [path.join(rootDir, ".env.local"), path.join(rootDir, ".env")],
  quiet: true,
});
