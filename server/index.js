'use strict';
const { createApp, defaultConfig } = require('./app');
const { pgStore, restoreWithRetries } = require('./persist');

(async () => {
  const overrides = {};
  if (process.env.DATABASE_URL) {
    // Hosting gratuito sin disco: la base se respalda en Postgres (p. ej. Neon).
    // Si Postgres falla, el juego arranca igual (sin respaldo) en vez de caerse:
    // así Render puede despertar el servidor y nadie se queda sin entrar.
    const store = pgStore(process.env.DATABASE_URL);
    const ok = await restoreWithRetries(store, defaultConfig().dbFile);
    if (ok) {
      overrides.store = store;
      overrides.backupStatus = 'activo';
    } else {
      overrides.backupStatus = 'sin conexión';
      console.error('ATENCIÓN: no se pudo conectar con la base de respaldo (DATABASE_URL). '
        + 'El juego arranca igual, pero en esta ejecución no se guarda ni se pisa la copia de respaldo. '
        + 'Revisá que la connection string de Neon sea correcta y que el proyecto de Neon exista.');
    }
  } else {
    console.log('Aviso: DATABASE_URL no está configurado; los datos se guardan solo en el disco local.');
  }
  const instance = createApp(overrides);
  const port = await instance.listen();
  console.log(`wakapoker escuchando en http://localhost:${port}`);

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    instance.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})().catch((e) => {
  console.error('No se pudo iniciar el servidor:', e);
  process.exit(1);
});
