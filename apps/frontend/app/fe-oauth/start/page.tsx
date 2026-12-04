"use client";

import { Suspense } from "react";

import OAuthStart from "@/components/OAuthStart";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { useTranslations } from "@/hooks/useTranslations";

function LoadingFallback() {
  const { t } = useTranslations();
  return <div>{t("common:loading")}</div>;
}

export default function OAuthStartPage() {
  return (
    <div className="relative min-h-screen">
      <div className="absolute top-4 right-4">
        <ThemeToggle />
      </div>
      <Suspense fallback={<LoadingFallback />}>
        <OAuthStart />
      </Suspense>
    </div>
  );
}
