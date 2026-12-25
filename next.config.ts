import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      // Public MCP endpoint contract: POST/GET/DELETE /mcp -> /api/mcp
      { source: "/mcp", destination: "/api/mcp" },
    ];
  },
};

export default nextConfig;
