/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';

  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}

interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
  readonly VITE_JMAP_SERVER_URL?: string;
  readonly VITE_ACCOUNTS_URL?: string;
  readonly VITE_APPOINTMENT_URL?: string;
  readonly VITE_SEND_URL?: string;
  readonly VITE_OIDC_ISSUER?: string;
  readonly VITE_OIDC_CLIENT_ID?: string;
  readonly VITE_APP_PASSWORD_ONLY?: string;
  readonly VITE_BROWSER_SESSION?: string;
  readonly VITE_LOCAL_STACK?: string;
  readonly VITE_SENDER_AVATAR_PROXY_URL?: string;
  readonly VITE_STAFF_APP_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
  readonly url: string;
}

/** Base URL of the PDF.js data files, from scripts/pdfjs-assets.mjs. */
declare const __PDFJS_ASSETS__: string;
