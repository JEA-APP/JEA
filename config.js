/*
 * Configuración pública de la pantalla de JEA.
 * Aquí NO va la dirección del servidor: solo su huella SHA-256, para que la
 * pantalla acepte únicamente el enlace verdadero que manda el administrador.
 * Si se hace una implementación nueva de Apps Script con otra URL, se cambia esta huella.

 * v19, entrar con Google (apagado mientras falten estas dos): googleCliente: 'número del cliente OAuth' y
 * api: 'dirección del servidor'. Con él, un teléfono nuevo se conecta con la cuenta de Google de cada persona, sin el enlace;
 * para eso la dirección del servidor sí tiene que ir aquí. También va en la propiedad del script GOOGLE_CLIENT_ID.
 */
window.JEA_CONFIG = Object.freeze({
  apiSha256: 'ef1825444414e64771edbaea27b19bf7e5a6e4e0521fad52d7a9abb9e59ad8b2'
});
