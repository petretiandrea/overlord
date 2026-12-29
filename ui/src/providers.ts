import { useEffect, useState } from "react";
import type { ProviderDescriptor } from "../../src/providers";
import { api } from "./api";

/** A registered provider as `GET /providers` returns it. */
export type Provider = ProviderDescriptor & { id: string };

/** The providers once: pages derive names, channels and intake choices from them. */
export function useProviders() {
  const [providers, setProviders] = useState<Provider[]>([]);
  useEffect(() => {
    void api<{ providers: Provider[] }>("/providers")
      .then((data) => setProviders(data.providers))
      .catch(() => setProviders([]));
  }, []);
  return providers;
}
