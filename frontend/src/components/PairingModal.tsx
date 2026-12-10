import { useEffect, useLayoutEffect, useRef } from "react";
import { defineQrlPairingModal, QrlPairingModal } from "@qrlwallet/connect-ui";
import type { Theme } from "@/lib/theme";

interface Props {
  uri: string;
  statusDetail: string;
  theme?: Theme;
  onNewConnection: () => void;
  onCancel: () => void;
}

/**
 * Thin React wrapper around <qrl-pairing-modal> from @qrlwallet/connect-ui,
 * replacing the hand-copied QR modal. Attributes sync via effects; the
 * element's qrl-new-connection / qrl-cancel events map onto the wallet hook.
 */
export function PairingModal({
  uri,
  statusDetail,
  theme = "light",
  onNewConnection,
  onCancel,
}: Props) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const elRef = useRef<QrlPairingModal | null>(null);
  const handlers = useRef({ onNewConnection, onCancel });
  handlers.current = { onNewConnection, onCancel };

  useLayoutEffect(() => {
    defineQrlPairingModal();
    const el = new QrlPairingModal();
    el.setAttribute("theme", theme);
    const onNew = () => handlers.current.onNewConnection();
    const onDismiss = () => handlers.current.onCancel();
    el.addEventListener("qrl-new-connection", onNew);
    el.addEventListener("qrl-cancel", onDismiss);
    hostRef.current?.append(el);
    elRef.current = el;
    return () => {
      // Layout cleanup runs before React detaches the host. The element's
      // disconnectedCallback emits qrl-cancel, so remove listeners first.
      el.removeEventListener("qrl-new-connection", onNew);
      el.removeEventListener("qrl-cancel", onDismiss);
      el.remove();
      elRef.current = null;
    };
  }, []);

  useEffect(() => {
    elRef.current?.setAttribute("theme", theme);
  }, [theme]);

  useEffect(() => {
    elRef.current?.setAttribute("uri", uri);
  }, [uri]);

  useEffect(() => {
    if (statusDetail) elRef.current?.setAttribute("status", statusDetail);
    else elRef.current?.removeAttribute("status");
  }, [statusDetail]);

  return <span ref={hostRef} />;
}
