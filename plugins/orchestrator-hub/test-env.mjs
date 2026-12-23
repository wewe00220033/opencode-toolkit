// Imported first by the tests, so they never read your own config.json.
process.env.ORCHESTRATOR_HUB_CONFIG = new URL("./test-config.json", import.meta.url).href;
process.env.ORCHESTRATOR_HUB_MODELS = new URL("./model_capabilities.example.json", import.meta.url).href;
