import { createServer } from "./server";
import { addDemoPatients } from "./demoPatients";
import { env, featureFlags } from "./env";
import { initializeSupabaseDemoSeed } from "./services/demoSeed";

const bootstrap = async () => {
  try {
    await initializeSupabaseDemoSeed();
  } catch (error) {
    console.warn("Unable to initialize Supabase demo accounts:", error);
  }

  // Demo mode only: more made-up patients, so visitors can try switching between them.
  if (!featureFlags.supabaseEnabled) addDemoPatients();

  const app = createServer();
  app.listen(env.port, () => {
    console.info(`CareCircle API listening on http://localhost:${env.port}`);
  });
};

void bootstrap();
