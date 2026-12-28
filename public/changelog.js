// Novedades de wakapoker. En cada actualización: subir VERSION y agregar la entrada nueva ARRIBA de todo.
export const VERSION = '1.02';

export const CHANGELOG = [
  {
    version: '1.02',
    date: '2026-12-28',
    title: 'Entrar solo con el nombre y recompras en torneos',
    changes: [
      'Se vuelve a entrar solo con el nombre, sin contraseña. Con el mismo nombre volvés a tu historial y tus estadísticas.',
      'Las cuentas que ya tenían contraseña también entran solo con el nombre: no se perdió nada.',
      'Sigue quedando guardado en el dispositivo: al abrir el link de una mesa entrás directo.',
      'Torneos con recompras: en los primeros 15 minutos (o los que elija el creador) se puede recomprar pagando otra entrada completa y se reciben las fichas iniciales.',
      'Cada recompra va entera al pozo y los premios suben solos.',
      'Si te quedás sin fichas en ese tiempo, tenés 1 minuto para decidir si recomprás o quedás eliminado.',
      'Las cuentas finales y el apartado Cuenta descuentan cada recompra como otra entrada.',
    ],
  },
  {
    version: '1.01',
    date: '2026-12-27',
    title: 'Cuentas con contraseña y estadísticas',
    changes: [
      'Ahora se entra con nombre y contraseña. Tu nombre en la mesa queda fijo y no se puede cambiar.',
      'Si ya jugabas con un nombre (por ejemplo, Andre), al entrar te pedimos crear una contraseña y conservás todo tu historial.',
      'La sesión queda iniciada en tu dispositivo: al abrir el link de una mesa entrás directo, sin volver a iniciar sesión.',
      'Nuevo apartado «Cuenta»: cuánto ganaste y perdiste hoy, esta semana, este mes y en toda la historia, torneos ganados, manos jugadas y tu mayor rival.',
      'Desde «Cuenta» podés cambiar tu contraseña y cerrar sesión.',
      'Nuevo apartado de novedades con el número de versión.',
    ],
  },
  {
    version: '1.00',
    date: '2026-12-25',
    title: 'Torneos, tapiz y all-in',
    changes: [
      'Torneos con entrada en Bs, fichas iniciales, ciegas que suben solas, reparto de premios y podio.',
      'Manual del torneo en el chat.',
      'Tapiz negro y dorado de wakapoker para los torneos.',
      'Fichas de colores que se tiran al pozo y vuelan al ganador.',
      'All-in: las cartas que faltan salen de a una calle; reparto realista del crupier.',
      'Votación para expulsar jugadores desde el chat.',
    ],
  },
];
