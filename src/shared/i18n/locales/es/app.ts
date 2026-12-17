import type en from '../en/app.ts'

export default {
  'app.endpoint.local': 'Local',
  'app.endpoint.remote': 'Remoto',

  'app.connection.connected': 'Conectado a {host}',
  'app.connection.disconnected': 'Desconectado de {host}',

  'app.sync.enabled': 'Navegación sincronizada (🔗) activada',
  'app.sync.disabled': 'Navegación sincronizada desactivada',
  'app.sync.folderMissing': 'Sync: la carpeta "{name}" no existe en {endpoint}',
  'app.sync.cannotGoUp': 'Sync: no se pudo subir de carpeta en {endpoint}',

  'app.transfer.needRemote': 'Selecciona al menos un servidor remoto para transferir archivos.',
  'app.transfer.needConnected': 'Conecta los servidores implicados antes de transferir archivos.',
  'app.transfer.upload': 'Subida',
  'app.transfer.download': 'Descarga',
  'app.transfer.queued_one': '{count} elemento en cola ({direction})',
  'app.transfer.queued_other': '{count} elementos en cola ({direction})',

  'app.finder.needRemote': 'Conéctate a un host remoto antes de arrastrar archivos desde el Finder.',
  'app.finder.queued_one': '{count} archivo del Finder en cola',
  'app.finder.queued_other': '{count} archivos del Finder en cola',
  'app.finder.uploading': 'Subiendo desde el Finder: {name}...',
  'app.finder.uploaded_one': '{count} archivo subido desde el Finder a {dir}',
  'app.finder.uploaded_other': '{count} archivos subidos desde el Finder a {dir}',
  'app.finder.diffUnavailable': 'Los archivos que arrastras desde fuera de Orca no se pueden comparar antes de subirlos.',

  'app.workspace.localSynced': 'Panel local sincronizado con {workspace}',
  'app.workspace.fallbackName': 'espacio de trabajo',
  'app.workspace.noneFocused': 'No hay ningún espacio de trabajo de Orca enfocado para sincronizar.',

  'app.hosts.removed': 'Conexión eliminada',
  'app.hosts.refreshed_one': '{count} host actualizado',
  'app.hosts.refreshed_other': '{count} hosts actualizados',

  'app.transfers.runningOne': '{name} ({percent}\u00a0%)',
  'app.transfers.runningMany_one': '{count} transferencia en curso ({percent}\u00a0%)',
  'app.transfers.runningMany_other': '{count} transferencias en curso ({percent}\u00a0%)',

  'app.extract.running': 'Descomprimiendo {name}...',
  'app.extract.done': 'Extraído en {path}',
  'app.copyPath.done': 'Ruta copiada',

  'app.pane.sendTo': 'Enviar a {target}',
  'app.pane.downloadToLocal': 'Descargar a local',
  'app.pane.bindSsh': 'Vincular SSH en {host}',
  'app.pane.connectTo': 'Conectar a {host}',
  'app.pane.bindSshHint':
    'Servidor remoto de Orca encontrado vía VPN ({endpoint}). Configura el vínculo SSH una vez para navegar por SFTP.',
  'app.pane.endpointFallback': 'endpoint',
  'app.pane.readyHint': 'Listo para abrir el puente SFTP a {host} ({source}).',
  'app.pane.manageHosts': 'Gestionar hosts',
  'app.pane.manageConnections': 'Gestionar conexiones',
  'app.pane.listingChanged': '{endpoint} ya no muestra los archivos para los que era esta acción. No se ha cambiado nada.',
  'app.pane.listingNotReady': '{endpoint} todavía no ha cargado ninguna carpeta. Vuelve a intentarlo cuando la haya cargado.',
  'app.pane.noEndpointHint': 'Elige un servidor en el título de arriba o configura una nueva conexión SSH/SFTP.',
  'app.pane.newConnection': 'Nueva conexión',

  'app.header.status.connected_one': '{count} sesión SFTP conectada',
  'app.header.status.connected_other': '{count} sesiones SFTP conectadas',
  'app.header.status.connecting': 'Conectando / reconectando sesión SFTP...',
  'app.header.status.none': 'Ninguna sesión SFTP conectada',
  'app.header.connectionsPill': 'Abrir / cerrar el gestor de conexiones y hosts SFTP',
  'app.header.connecting': 'Conectando...',
  'app.header.onlineCount': '{count} en línea',
  'app.header.offline': 'Sin conexión',
  'app.header.syncOn': 'Navegación sincronizada ACTIVA ({left} ⇄ {right})',
  'app.header.syncOff': 'Activar navegación sincronizada ({left} ⇄ {right})',
  'app.header.transferQueue': 'Abrir / cerrar la cola de transferencias',
  'app.header.goToWorkspace': 'Ir a la carpeta del espacio de trabajo activo en Orca',
  'app.header.connections': 'Conexiones y hosts SFTP (abrir / cerrar)',
  'app.header.quickHub': 'Centro SFTP (abrir / cerrar)',
  'app.header.layoutTooNarrow': 'Amplía la barra lateral (≥ 520 px) para activar el modo dividido',
  'app.header.layoutToSplit': 'Cambiar al modo dividido (lado a lado)',
  'app.header.layoutToTabs': 'Cambiar al modo pestañas (compacto)',

  'app.tabs.transfers': 'Transferencias',
  'app.tabs.transfersShort': 'Transf.',
  'app.tabs.transferQueue': 'Cola de transferencias',
  'app.split.dragToResize': 'Arrastra para cambiar el tamaño',
  'app.drawer.paused_one': '{count} en pausa',
  'app.drawer.paused_other': '{count} en pausa',
  'app.drawer.completed_one': '{count} completada',
  'app.drawer.completed_other': '{count} completadas',

  'app.editor.saved': 'Guardado: {name}',
  'app.editor.reloaded': 'Archivo recargado',

  'app.mkdir.title': 'Nueva carpeta ({endpoint})',
  'app.mkdir.label': 'Nombre de la carpeta',
  'app.mkdir.placeholder': 'mi-carpeta',
  'app.mkdir.confirm': 'Crear carpeta',
  'app.mkdir.done': 'Carpeta "{name}" creada',

  'app.newFile.title': 'Nuevo archivo ({endpoint})',
  'app.newFile.label': 'Nombre del archivo',
  'app.newFile.placeholder': 'notas.md',
  'app.newFile.confirm': 'Crear y abrir',
  'app.newFile.done': 'Archivo "{name}" creado',

  'app.rename.action': 'Renombrar',
  'app.rename.label': 'Nuevo nombre',
  'app.rename.done': 'Renombrado a "{name}"',

  'app.chmod.title': 'Permisos (chmod) — {name}',
  'app.chmod.current': 'Actual: {permissions} ({octal})',
  'app.chmod.label': 'Modo octal (p. ej., 644, 755, 600)',
  'app.chmod.confirm': 'Aplicar',
  'app.chmod.done': 'Permisos cambiados a {mode}',

  'app.compress.done': 'Comprimido: {name}',
  'app.delete.done_one': '{count} elemento eliminado',
  'app.delete.done_other': '{count} elementos eliminados'
} satisfies Record<keyof typeof en, string>
