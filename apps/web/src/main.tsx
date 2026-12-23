import React from "react";
import ReactDOM from "react-dom/client";
import { Toaster } from "react-hot-toast";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import "./index.css";
import { AppDataProvider } from "./context/AppDataContext";
import { AiConsentDialog } from "./components/AiConsent";
import { ErrorBoundary } from "./components/ErrorBoundary";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {/* React Router 7: the former v7_* future flags are now the default behavior. */}
    <BrowserRouter>
      <AppDataProvider>
        <ErrorBoundary>
          <App />
          <AiConsentDialog />
        </ErrorBoundary>
        <Toaster
          position="top-right"
          toastOptions={{
            style: {
              borderRadius: "18px",
              background: "var(--color-surface)",
              color: "var(--color-text-primary)",
              border: "1px solid var(--color-border)",
            },
          }}
        />
      </AppDataProvider>
    </BrowserRouter>
  </React.StrictMode>,
);
