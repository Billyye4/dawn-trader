import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense } from "react";
import { DemoBanner } from "@/components/shell/DemoBanner";
import { Dock } from "@/components/shell/Dock";
import { InboxDot } from "@/components/shell/InboxDot";
import { Header } from "@/components/shell/Header";
import { WorkerNotice } from "@/components/shell/WorkerNotice";
import { DEFAULT_THEME, themeScript } from "@/lib/themes";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Dawn",
  description: "Personal stock dashboard with a checklist-gated trading agent",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    // data-theme is the server default; the inline script below swaps in the
    // saved theme and mode before first paint, so React must accept the DOM.
    <html
      lang="en"
      data-theme={DEFAULT_THEME}
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="flex min-h-full flex-col tabular-nums">
        <Suspense fallback={null}>
          <DemoBanner />
        </Suspense>
        <Header />
        <Suspense fallback={null}>
          <WorkerNotice />
        </Suspense>
        <main className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col px-5 pt-7 pb-32 sm:px-8">{children}</main>
        <Dock inboxDot={<Suspense fallback={null}><InboxDot /></Suspense>} />
      </body>
    </html>
  );
}
