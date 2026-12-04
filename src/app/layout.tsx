import React from 'react';
import type { Metadata } from 'next';
import { resolveOptionalAuthSessionContext } from '@/modules/shared-ops/auth/auth-routes.handler';
import { AppShellHeader } from './components/AppShellHeader';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Operations Inventory ERP',
  description:
    'Multi-tenant salvage, logistics, and cannabis compliance operations workspace.',
};

export default async function RootLayout({
  children,
}: {
  readonly children: React.ReactNode;
}): Promise<React.ReactElement> {
  const session = await resolveOptionalAuthSessionContext();

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          backgroundColor: '#F8FAFC',
          color: '#0F172A',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <AppShellHeader session={session} />
        {children}
      </body>
    </html>
  );
}
