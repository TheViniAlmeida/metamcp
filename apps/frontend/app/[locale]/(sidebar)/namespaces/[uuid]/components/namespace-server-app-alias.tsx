"use client";

import { Copy, Pencil } from "lucide-react";
import React, { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslations } from "@/hooks/useTranslations";
import {
  appRouteUrl,
  appSegmentFor,
  parseAppAliasInput,
} from "@/lib/app-route";
import { authClient } from "@/lib/auth-client";
import { getAppUrl } from "@/lib/env";
import { trpc } from "@/lib/trpc";

/**
 * The app alias cell of a namespace's server table: the mount's alias, the
 * per-app address (`/metamcp/<endpoint>/app/<app>/mcp`) for every endpoint
 * on the namespace, and, for an administrator, the editor.
 *
 * The editor renders only for an administrator, which is presentation only:
 * `namespaces.setServerAppAlias` is adminProcedure, and the backend is the
 * boundary. Same fail-closed role idiom as the tool policy switch.
 */
export function NamespaceServerAppAlias({
  namespaceUuid,
  server,
  endpointNames,
  otherServerNames,
}: {
  namespaceUuid: string;
  server: { uuid: string; name: string; app_alias?: string | null };
  endpointNames: readonly string[];
  otherServerNames: readonly string[];
}) {
  const { t } = useTranslations();
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(server.app_alias ?? "");

  const [isAdmin, setIsAdmin] = useState(false);
  const loadRole = useCallback(() => {
    authClient
      .getSession()
      .then((session) => {
        const role = (session?.data?.user as { role?: string } | undefined)
          ?.role;
        setIsAdmin(role === "admin");
      })
      .catch(() => setIsAdmin(false));
  }, []);
  useEffect(() => {
    loadRole();
  }, [loadRole]);

  const mutation = trpc.frontend.namespaces.setServerAppAlias.useMutation({
    onSuccess: (data) => {
      if (data.success) {
        utils.frontend.namespaces.get.invalidate({ uuid: namespaceUuid });
        toast.success(t("namespaces:serversTable.appAliasSaved"));
        setOpen(false);
      } else {
        toast.error(t("namespaces:serversTable.appAliasSaveFailed"), {
          description: data.message,
        });
      }
    },
    onError: (error) => {
      toast.error(t("namespaces:serversTable.appAliasSaveFailed"), {
        description: error.message,
      });
    },
  });

  const parsed = parseAppAliasInput(draft, otherServerNames);
  const segment = appSegmentFor(server);
  const addresses = endpointNames.map((endpoint) =>
    appRouteUrl(getAppUrl(), endpoint, segment),
  );

  return (
    <div className="space-y-1 px-3 py-2 max-w-[28rem]">
      <div className="flex items-center gap-2">
        <span className="font-mono text-sm">
          {server.app_alias ?? <span className="text-muted-foreground">—</span>}
        </span>
        {isAdmin && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0"
            aria-label={t("namespaces:serversTable.appAliasEdit", {
              name: server.name,
            })}
            onClick={() => {
              setDraft(server.app_alias ?? "");
              setOpen(true);
            }}
          >
            <Pencil className="h-3 w-3" />
          </Button>
        )}
      </div>
      {addresses.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("namespaces:serversTable.appAliasNoEndpoint")}
        </p>
      ) : (
        addresses.map((address) => (
          <div key={address} className="flex items-center gap-1">
            <span
              className="text-xs text-muted-foreground font-mono truncate"
              title={address}
            >
              {address}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-5 w-5 p-0 shrink-0"
              aria-label={t("namespaces:serversTable.copyAppAddress")}
              onClick={() => navigator.clipboard.writeText(address)}
            >
              <Copy className="h-3 w-3" />
            </Button>
          </div>
        ))
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("namespaces:serversTable.appAliasEdit", { name: server.name })}
            </DialogTitle>
            <DialogDescription>
              {t("namespaces:serversTable.appAliasHelp")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor={`app-alias-${server.uuid}`}>
                {t("namespaces:serversTable.appAlias")}
              </Label>
              <Input
                id={`app-alias-${server.uuid}`}
                value={draft}
                placeholder={t("namespaces:serversTable.appAliasPlaceholder")}
                onChange={(event) => setDraft(event.target.value)}
                maxLength={63}
                autoComplete="off"
              />
              {!parsed.ok && (
                <p className="text-xs text-destructive">
                  {parsed.reason === "invalid"
                    ? t("namespaces:serversTable.appAliasInvalid")
                    : t("namespaces:serversTable.appAliasIsServerName")}
                </p>
              )}
              {parsed.ok && endpointNames[0] !== undefined && (
                <p className="text-xs text-muted-foreground font-mono break-all">
                  {t("namespaces:serversTable.appAddress")}:{" "}
                  {appRouteUrl(
                    getAppUrl(),
                    endpointNames[0],
                    parsed.value ?? server.name,
                  )}
                </p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {t("common:cancel")}
            </Button>
            <Button
              disabled={!parsed.ok || mutation.isPending}
              onClick={() => {
                if (!parsed.ok) return;
                mutation.mutate({
                  namespaceUuid,
                  serverUuid: server.uuid,
                  appAlias: parsed.value,
                });
              }}
            >
              {t("common:save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
