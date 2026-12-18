import { useState, type FormEvent } from "react";
import { signIn, useStore } from "../store/store.ts";

export function TokenScreen() {
  const checking = useStore((s) => s.auth === "checking");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setError(await signIn(token.trim()));
  };

  return (
    <main className="token-screen">
      <form className="token-card" onSubmit={submit}>
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          deepbots
        </div>
        <h1>Console do operador</h1>
        <p className="muted">
          Cole o token de operador da API (<code>DEEPBOTS_API_TOKEN</code>). Ele fica salvo só neste navegador.
        </p>
        <label className="field">
          <span>Token</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={token}
            onChange={(e) => setToken(e.target.value)}
            aria-invalid={!!error}
            aria-describedby={error ? "token-error" : undefined}
          />
        </label>
        {error && (
          <p id="token-error" className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn-primary" type="submit" disabled={checking || !token.trim()}>
          {checking ? "Conferindo…" : "Entrar"}
        </button>
      </form>
    </main>
  );
}
