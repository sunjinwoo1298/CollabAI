import type { NextConfig } from "next";
import path from "path";

// The standalone server is only for the Docker image. Vercel packages the app
// itself, and its build fails with standalone output.
const nextConfig: NextConfig = process.env.VERCEL
  ? {}
  : {
      output: "standalone",
      outputFileTracingRoot: path.join(__dirname),
    };

export default nextConfig;
