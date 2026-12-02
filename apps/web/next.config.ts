import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // `next dev` and `next build` must not share a folder: a dev server running during a
  // build overwrites its chunks and the compiled app then fails with "Cannot find module".
  distDir: process.env.NODE_ENV === 'development' ? '.next-dev' : '.next',
  transpilePackages: ['@crm/shared'],
  env: {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001',
  },
};

export default nextConfig;
