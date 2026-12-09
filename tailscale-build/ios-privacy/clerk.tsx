// Privacy build: Metro resolves "@clerk/expo" here. Privacy Connect is off, so nobody signs in.
import type { ReactNode } from "react";

export function ClerkProvider(props: { readonly children: ReactNode }) {
  return props.children;
}

export function getClerkInstance(): never {
  throw new Error("Privacy Connect is disabled in this build.");
}

const signedOut = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  sessionId: null,
  getToken: async () => null,
  signOut: async () => {},
} as const;

export function useAuth(_options?: unknown) {
  return signedOut;
}

export function useUser() {
  return { isLoaded: true, isSignedIn: false, user: null } as const;
}
