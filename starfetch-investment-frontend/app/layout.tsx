import type { Metadata } from "next";
import localFont from "next/font/local";
import { AuthProvider } from "@/components/auth/AuthProvider";
import "./globals.css";

// Bundle the existing Manrope variable font so builds do not depend on Google Fonts.
// The included font is distributed under the SIL Open Font License (public/fonts/OFL.txt).
const manrope = localFont({
  src: "../public/fonts/Manrope-Variable.ttf",
  weight: "400 800",
  display: "swap",
  variable: "--font-manrope",
});

export const metadata: Metadata = {
  title: "Starfetch Investment Limited | Invest with clarity",
  description: "A frontend landing page for Starfetch Investment Limited, built with Next.js, TypeScript and Tailwind CSS.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={manrope.variable}>
      <body><AuthProvider>{children}</AuthProvider></body>
    </html>
  );
}
