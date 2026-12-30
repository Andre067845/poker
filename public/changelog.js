// Novedades de wakapoker. En cada actualización: subir VERSION y agregar la entrada nueva ARRIBA de todo.
export const VERSION = '1.06';

export const CHANGELOG = [
  {
    version: '1.06',
    date: '2026-12-30',
    title: 'Personajes de tamaño normal y masajes en los hombros',
    changes: [
      'Arreglado: los personajes y sus cajas volvieron a su tamaño normal. Se achicaban aunque hubiera pocos jugadores en la mesa.',
      'Solo con la mesa llena en una pantalla chica se achican un poco, y nunca tanto como antes.',
      'Si un jugador queda pegado al borde o a otro, se corre un poquito en vez de achicar a todos.',
      'El masaje ahora se ve bien: las manos quedan apoyadas en los hombros, con los dedos hacia adelante, y los brazos van por detrás de la cabeza, como alguien parado atrás.',
    ],
  },
  {
    version: '1.05',
    date: '2026-12-30',
    title: 'Masajes y ninguna ficha encima de las cartas',
    changes: [
      'Nuevo: escribí /masaje y el nombre de un jugador en el chat (por ejemplo /masaje Andre) y le aparecen unas manos en los hombros haciéndole masajes. Sirve sin acentos, en minúsculas o con el comienzo del nombre.',
      'Arreglado: las fichas de las apuestas y del bote ya no tapan nunca las cartas comunitarias, en la compu y en el celular.',
      'Con muchos jugadores en el celular, los jugadores se achican y se acomodan solos para no pisarse ni tapar las cartas.',
      'Al recargar la página en medio de una mano ya no se repite el reparto ni el flop.',
      'En el celular el resultado de la mano aparece en el panel de abajo, así no tapa la mesa.',
      'Cuando te toca en el celular vertical, el panel de botones es más compacto y se ve más mesa.',
      'En el celular horizontal el panel de la derecha es más angosto y la mesa más grande.',
      'Los carteles del ganador y del all-in buscan un lugar donde no tapen a nadie.',
      'En celulares chicos se ve completa la pestaña "Cuenta" y el globo de chat del jugador de arriba ya no tapa al crupier.',
    ],
  },
  {
    version: '1.04',
    date: '2026-12-29',
    title: 'Cartas de a una otra vez y fichas que no tapan',
    changes: [
      'Arreglado: las cartas comunitarias vuelven a salir de a una y darse vuelta una por una (también en el all-in), aunque alguien escriba o cambie el panel en ese momento.',
      'En el all-in hay un poco más de pausa entre el flop, el turn y el river.',
      'En el celular, las fichas del bote van debajo de "Bote" y ya no tapan las cartas.',
      'Las cartas comunitarias quedan siempre a la misma altura: al terminar la mano el cartel del ganador ya no tapa a los jugadores de arriba.',
      'El aviso de "Te quedaste sin fichas" es más chico para que se vea la mesa.',
    ],
  },
  {
    version: '1.03',
    date: '2026-12-28',
    title: 'Recompra solo sin fichas y mesa sin cosas tapadas',
    changes: [
      'La recompra del torneo aparece solo cuando perdés todas tus fichas. Mientras tengas fichas, no hay botón de recarga.',
      'Al quedarte sin fichas elegís: 💵 Recomprar u 👀 Observar (quedás eliminado y seguís mirando la mesa).',
      'Arreglado: después de tu turno la mesa ya no se desacomoda. En el celular la mesa vertical queda fija aunque cambie el panel de abajo.',
      'Las cartas del que se retira vuelven al crupier en vez de caer encima de las cartas comunitarias.',
      'Los jugadores retirados se ven apagados pero ya no transparentes.',
      'Los mensajes del chat se ven siempre: van por encima de todo y, para los de arriba, debajo del jugador.',
      'En el celular el chat se cierra solo al mandar un mensaje, así ves tu globo en la mesa.',
      'Las fichas de las subidas ya no tapan al crupier ni a los jugadores, y ningún jugador queda debajo de las barras.',
    ],
  },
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
