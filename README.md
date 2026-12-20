# Caza Recompensas

Bot que lee las ofertas publicadas por varias comunidades y las envía a un sitio de destino a través de su endpoint de ingesta. Corre solo en GitHub Actions, sin depender de ningún equipo propio.

Estado: lee tres fuentes y publica en el sitio de destino. `npm run dry-run [fuente]` muestra lo que enviaría sin publicar nada; `npm run check` corre typecheck y tests.

## Principios

1. **Solo hechos, no contenido.** De cada post se toma el enlace de la tienda, el cupón, el precio, la categoría y un título. Las fotos las pone el sitio de destino, desde la tienda; la descripción no se copia.
2. **Nunca se reenvía el afiliado de otra comunidad.** El bot resuelve el enlace corto hasta la tienda (las tiendas bloquean con frecuencia al servidor del destino) y quita los parámetros de afiliado; si la tienda responde con una página de error deja el enlace original. El destino lo limpia otra vez y añade el suyo.
3. **El destino decide.** Rechaza duplicados, tiendas desconocidas, ofertas vencidas y ofertas sin imágenes; el bot solo recuerda lo ya decidido.
4. **Una fuente rota no detiene a las demás.** Se registra el fallo, se sigue con las otras y la corrida termina en error para que GitHub avise por correo. La excepción es una fuente que responde con su verificación contra bots: el bot no intenta pasarla, la salta en esa corrida y lo deja como aviso, sin marcar la corrida como fallida.

## Cómo funciona

```text
GitHub Actions (se encadena: una corrida cada hora)
  para cada fuente: leer su lista → quitar posts ya vistos o vencidos → enviar del más antiguo al más nuevo
                                                                      │
                         POST {TARGET_URL}/api/bot/ingest ◄───────────┘   (Authorization: Bearer BOT_INGEST_SECRET)
```

| Respuesta del destino  | Qué hace el bot                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 201 publicada          | Recuerda el post                                                                                                                           |
| 409 duplicada          | Recuerda el post                                                                                                                           |
| 422 no publicable      | Lo reintenta en cada corrida mientras sea reciente, salvo si ya venció (`expired`): una tienda nueva o un arreglo puede hacerlo publicable |
| 429 límite del destino | Corta la corrida; el resto queda para la siguiente                                                                                         |
| 5xx / red              | Reintenta esa oferta en la próxima corrida                                                                                                 |
| 401 / 503              | Para y termina con error (secreto malo o endpoint apagado)                                                                                 |

## Qué publica

El bot sigue a las comunidades, no copia sus páginas. **No hay tope de publicaciones**, pero sí una cola:

1. Solo posts **recientes**: publicados hace menos de 4 horas (`BOT_MAX_AGE_MINUTES`, 240 minutos), para cubrir una corrida que falle o se retrase. Así la primera corrida no sube la portada entera.
2. Se quitan los ya vistos y los que ya vencieron.
3. Las ofertas de **todas las fuentes** entran en una sola cola, ordenadas de la más antigua a la más nueva, y se publican **una cada 2 minutos** (`BOT_GAP_SECONDS`). Tras un duplicado o un rechazo solo se espera 3 s, porque no se publicó nada.
4. Una corrida deja de empezar ofertas a los 50 minutos para terminar antes de la siguiente; lo que quede espera a la corrida siguiente mientras siga dentro de la ventana de 4 horas.

Al ritmo de 2 min salen como máximo unas 25 ofertas por corrida. `npm run dry-run` muestra exactamente qué se enviaría.

## Fuentes

Ninguna tiene API oficial. Hay dos formas de leerlas (`src/sources`):

- **Datos embebidos en el HTML:** algunas páginas traen el listado como JSON dentro de la propia página. Se lee con `fetch`, sin navegador, y suele incluir precio, cupón y fecha de fin.
- **Aplicaciones de una sola página:** el HTML llega vacío, así que se renderizan con Playwright. Si el enlace de la tienda, el cupón o la imagen (`og:image`) solo están en la página de cada oferta, se abre únicamente para las no vistas y recientes (máx. 12 a 15 por corrida). Los enlaces de Mercado Libre que van a un perfil (`/social/…`) se cambian por el producto destacado de esa página y su foto de Mercado Libre; si la página no muestra ninguno, la oferta no se envía (`no_product_link`). Los enlaces de Amazon OneLink (`amazon.co.uk/…?ar_su=`) se desenvuelven al producto real. Un post que es un cupón de tienda (el título lo dice —«Cupón de descuento en ENEBA 13%»— y trae código; un producto «con cupón» sigue siendo producto) se manda como cupón (`kind: "coupon"`): con su descuento (porcentaje o valor en COP/USD, del título o de la tarjeta), el texto del post y, si lo tiene, el enlace del botón «APLICAR CUPÓN»; puede no tener enlace.

Agregar una fuente es crear un archivo en `src/sources` que cumpla `Source` (ver `src/types.ts`) y registrarlo en `src/sources/index.ts`.

## Configuración

| Nombre                | Dónde                     | Qué es                                                           |
| --------------------- | ------------------------- | ---------------------------------------------------------------- |
| `TARGET_URL`          | Variable de Actions / env | Origen del sitio de destino                                      |
| `BOT_INGEST_SECRET`   | Secreto de Actions / env  | Secreto compartido que abre el endpoint de ingesta (≥ 24 car.)   |
| `BOT_ENABLED`         | Variable de Actions       | `true` enciende el workflow; sin ella no corre                   |
| `STATE_FILE`          | env (opcional)            | Dónde se guardan los posts ya vistos (`seen-posts.json`)         |
| `BOT_MAX_AGE_MINUTES` | Variable de Actions       | Antigüedad máxima de un post en minutos (240)                    |
| `BOT_GAP_SECONDS`     | Variable de Actions       | Espera tras cada oferta publicada (120)                          |
| `BOT_CYCLE_MINUTES`   | Variable de Actions       | Minutos entre el inicio de una corrida y el de la siguiente (30) |
| `ONLY_SOURCE`         | env (opcional)            | Corre una sola fuente, por su nombre en `src/sources`            |

Puesta en marcha: Settings → Secrets and variables → Actions → definir `BOT_INGEST_SECRET`, `TARGET_URL` y `BOT_ENABLED=true`; luego Actions → run bot → Run workflow **una vez**: desde ahí sigue solo.

### Cómo se mantiene corriendo

El cron de GitHub no es fiable (en este repositorio disparó una sola vez en varias horas), así que el workflow **se encadena a sí mismo**: su último paso espera hasta que se cumpla una hora desde que empezó y lanza la siguiente corrida con el token del propio trabajo. El cron (`7 * * * *`) queda solo como respaldo: si la cadena se rompe, la próxima ejecución programada que GitHub sí dispare la reinicia. Nunca hay dos corridas a la vez (`concurrency`). Cada corrida encola la siguiente aunque ya haya otra esperando: GitHub deja una sola pendiente y cancela la anterior, así que una corrida atascada en su cola (el 6 de diciembre una programada esperó casi 4 horas) queda reemplazada en vez de detener la cadena.

- **Detenerlo:** poner `BOT_ENABLED` en otra cosa que `true`, o cancelar la corrida en curso (un cancelado no encadena la siguiente). Una corrida que falla sí encadena: una fuente rota no debe parar el bot.
- **Reiniciarlo:** Actions → run bot → Run workflow. El campo `cycle_minutes` fija cuántos minutos pasan hasta la siguiente (60 por defecto).

Cada corrida cuesta unos 2–3 minutos (instala Chromium). El repositorio es público, así que los minutos de Actions no tienen límite; en uno privado (2000 min/mes) habría que bajar la frecuencia. Los posts ya vistos viven en la caché de Actions (se pierden tras 7 días sin corridas; el destino rechaza los duplicados igual).

## Pendiente

- Panel de administración y tabla de estado en Supabase (posts vistos, corridas, errores por fuente, interruptor de pausa).
- Leer los cupones y categorías que algunas fuentes no muestran en su listado.
