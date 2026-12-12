import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/newsreader';
import './globals.css';
import WorkspaceFrame from './workspace-frame';

export const metadata: Metadata = {
  title: 'ViralLens | Document workspace',
  description: 'Private document library with cited answers.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full">
        <WorkspaceFrame>{children}</WorkspaceFrame>
      </body>
    </html>
  );
}
