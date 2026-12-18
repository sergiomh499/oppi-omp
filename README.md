# oppi-omp

Adaptación de [`huggingface/oppi`](https://github.com/huggingface/oppi) para **Oh My Pi (`omp`)**.

Carga `oppi` (prompt minimalista, `bash` con timeout por defecto y preservación de procesos en background, recorte head+tail, colapso de `\r`, `read` con ruta de imagen, `edit` multi-cambio con diff y `write` compacto) corrigiendo las incompatibilidades detectadas al cargar `extension/oppi.ts` original en `omp 19.5.1`.

## Qué corrige respecto a `huggingface/oppi` en `omp`

| Problema en `omp 19.5.1` con `oppi.ts` original | Fix en `oppi-omp.ts` |
|---|---|
| `edit` delegaba a `createEditToolDefinition` (formato `@@:open` en `omp`) y **fallaba silenciosamente** devolviendo `"Edited ..."` sin modificar el archivo | Implementación propia de multi-edit exacto: valida unicidad y solapamientos, preserva CRLF/BOM, escritura atómica (rename) y diff con números de línea |
| `prepareArguments` no existe en `omp`, así que los **aliases** (`file_path`, `cmd`, `old_string`, `timeoutSeconds`, ...) y los errores `missing_arg` nunca se ejecutaban | Schemas `additionalProperties: true` con normalización de aliases y `requireArgs()` dentro de `execute()` |
| `write` heredaba la descripción extensa de `omp` (`SHOULD edit existing files...`) | Tool `write` propia con descripción mínima, `mkdir -p` automático y resumen de líneas/bytes |
| Sin `--tools`, `omp` sigue exponiendo las otras 7 tools (`eval`, `glob`, `grep`, `task`, `wait`, `todo`, `web_search`) | Documentado el uso recomendado con `--tools bash,read,edit,write` |

## Uso

No hace falta instalarlo globalmente (así no altera tus sesiones habituales de `omp`):

```bash
# Modo oppi puro (solo las 4 tools)
omp --tools bash,read,edit,write -e /ruta/a/oppi-omp/extension/oppi-omp.ts "tu tarea"

# Manteniendo las demás tools de omp pero con bash/read/edit/write y prompt de oppi
omp -e /ruta/a/oppi-omp/extension/oppi-omp.ts "tu tarea"
```

Variables de entorno (idénticas a `huggingface/oppi`):

- `OPPI_BASH_TIMEOUT`: segundos antes de detener un comando en foreground (por defecto `300`).
- `OPPI_MAX_OUTPUT_CHARS`: límite de salida antes de recortar 1/3 inicio + 2/3 final (por defecto `12000`).
- `OPPI_OUTPUT_DIR`: directorio para logs de salida completa (por defecto `/tmp/oppi-output`).

## Tests

```bash
python3 tests/run_scenarios.py
```

Ejecuta los 10 escenarios de comportamiento de `oppi` (`bg_server_no_redirect`, `timeout_keeps_bg`, `hang_no_timeout`, `long_output`, `progress_bar`, `image_read`, `multi_edit`, `aliases`, `missing_arg`, `write`) contra un servidor OpenAI mock local.

## Créditos

Basado en [`huggingface/oppi`](https://github.com/huggingface/oppi) (Apache-2.0 / diseño de herramientas y prompt de Harness Leaderboard).
