// Dialog to use a Jupyter server that is already running, on this Mac or elsewhere.
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../lib/ipc";
import { basename } from "../../lib/paths";
import { useStore } from "../../lib/store";
import { connectJupyterServer, discoverJupyterServers, jupyterServerStore, shortAddress, type FoundServer } from "../../state/jupyterServer";
import { setConnectJupyter, uiStore } from "../../state/ui";
import { LoaderCircle, RefreshCw, Server, X } from "../icons";

export function ConnectServerDialog() {
  const open = useStore(uiStore, (s) => s.connectJupyter);
  return open ? <ConnectServer /> : null;
}

function ConnectServer() {
  const setup = useStore(jupyterServerStore, (s) => s.setup);
  const current = useStore(jupyterServerStore, (s) => s.info?.url);
  const [address, setAddress] = useState(() => jupyterServerStore.get().external?.url ?? "");
  const [servers, setServers] = useState<FoundServer[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const close = () => setConnectJupyter(false);

  const search = () => {
    setServers(null);
    discoverJupyterServers().then(setServers, () => setServers([]));
  };
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    search();
  }, []);

  const connect = async (url: string, rootDir: string | null = null) => {
    if (busy || !url.trim()) return;
    setBusy(url);
    setError(null);
    try {
      await connectJupyterServer(url, rootDir);
      close();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(null);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className="modal connect-server"
        role="dialog"
        aria-modal="true"
        aria-label="Connect to a Jupyter server"
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          close();
        }}
      >
        <div className="connect-head">
          <div className="modal-title">Connect to a Jupyter server</div>
          <button className="icon-btn" title="Close (Esc)" aria-label="Close" onClick={close}>
            <X size={15} />
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void connect(address);
          }}
        >
          <label className="connect-label" htmlFor="jupyter-address">
            Address
          </label>
          <div className="connect-row">
            <input id="jupyter-address" ref={inputRef} className="text-input" value={address} placeholder="http://localhost:8888/?token=…" spellCheck={false} autoComplete="off" onChange={(e) => setAddress(e.target.value)} />
            <button className="btn primary" type="submit" disabled={!address.trim() || !!busy}>
              {busy === address ? <LoaderCircle size={13} className="spin" /> : null} Connect
            </button>
          </div>
        </form>
        {error && <pre className="nbp-error">{error}</pre>}
        <div className="connect-hint">Paste the address the server printed when it started, with its token. This project remembers the address, not the token.</div>

        <div className="connect-found-head">
          <span>Running on this Mac</span>
          <button className="icon-btn small" title="Search again" onClick={search} disabled={!servers}>
            <RefreshCw size={12} className={servers ? "" : "spin"} />
          </button>
        </div>
        <div className="connect-found">
          {servers?.map((s) => (
            <button key={s.url} className="connect-server-row" disabled={!!busy || s.url === current} onClick={() => void connect(s.url, s.root_dir)}>
              <Server size={14} />
              <span className="connect-server-text">
                <b>{shortAddress(s.url)}</b>
                <span title={s.root_dir ?? undefined}>{s.root_dir ? `Folder ${basename(s.root_dir)}` : `Process ${s.pid}`}</span>
              </span>
              <span className="connect-server-action">{busy === s.url ? <LoaderCircle size={13} className="spin" /> : s.url === current ? "Connected" : "Connect"}</span>
            </button>
          ))}
          {servers?.length === 0 && <div className="nbp-hint">No other Jupyter server is running.</div>}
          {!servers && <div className="nbp-hint">{setup ? `Setting up Jupyter for the first time. ${setup}` : "Searching…"}</div>}
        </div>
      </div>
    </div>
  );
}
