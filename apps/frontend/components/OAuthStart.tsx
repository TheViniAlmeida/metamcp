"use client";

import { useEffect, useRef, useState } from "react";

import { useTranslations } from "@/hooks/useTranslations";

import { logOAuthFailure } from "../lib/oauth-attempt-guard";
import { runPendingOAuthStart } from "../lib/oauth-start";

// Starts the Inspector's upstream OAuth flow on its own document; see
// lib/oauth-start for why. On success the SDK navigates to the authorization
// server; this component only reports a failure.
const OAuthStart = () => {
  const { t } = useTranslations();
  const hasStartedRef = useRef(false);
  const [failed, setFailed] = useState<false | "start" | "not-admin">(false);

  useEffect(() => {
    if (hasStartedRef.current) return;
    hasStartedRef.current = true;

    void (async () => {
      try {
        const outcome = await runPendingOAuthStart();
        if (outcome.kind === "authorized") {
          window.location.href = outcome.returnTo;
        } else if (outcome.kind === "refused") {
          setFailed(outcome.reason === "not-admin" ? "not-admin" : "start");
        }
      } catch (error) {
        logOAuthFailure("start", error);
        setFailed("start");
      }
    })();
  }, []);

  return (
    <div className="flex flex-col items-center justify-center h-screen gap-4">
      <p className="text-lg text-gray-500">
        {failed === "not-admin"
          ? t("common:oauth.adminOnly")
          : failed
            ? t("common:oauth.startFailed")
            : t("common:oauth.authorizationInProgress")}
      </p>
      {failed && (
        // A plain <a>, not next/link: leaving this document must be a full
        // load, or the next page would keep this document's wider connect-src.
        // eslint-disable-next-line @next/next/no-html-link-for-pages
        <a className="underline" href="/mcp-servers">
          {t("common:oauth.backToServers")}
        </a>
      )}
    </div>
  );
};

export default OAuthStart;
