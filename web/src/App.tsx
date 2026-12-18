import { Shell } from "./components/Shell.tsx";
import { TokenScreen } from "./components/TokenScreen.tsx";
import { useStore } from "./store/store.ts";

export function App() {
  const auth = useStore((s) => s.auth);
  return auth === "ok" ? <Shell /> : <TokenScreen />;
}
