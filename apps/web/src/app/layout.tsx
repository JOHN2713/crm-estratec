import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'CRM WhatsApp',
  description: 'CRM de ventas conectado a WhatsApp',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="es-EC">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
