// Uruchamia Swagger UI na stronie dokumentacji. Adresy przychodzą z atrybutów `data-*`.
(() => {
  const box = document.getElementById('swagger');
  const { spec, server, base } = box.dataset;
  window.ui = window.SwaggerUIBundle({
    url: spec,
    domNode: box,
    deepLinking: true,
    docExpansion: 'list',
    defaultModelsExpandDepth: 0,
    tryItOutEnabled: true,
    // Tylko odczyt: token administracyjny nie ma czego szukać w formularzu na stronie.
    supportedSubmitMethods: ['get'],
    validatorUrl: null,
    syntaxHighlight: { theme: 'nord' },
    // „Execute” pyta serwer, z którego pochodzi ta strona, także pod adresem testowym —
    // opis ma w `servers` adres publiczny instancji.
    responseInterceptor: (res) => {
      if (new URL(res.url, location.href).pathname === new URL(spec, location.href).pathname && typeof res.text === 'string') {
        res.text = res.text.replace(`url: "${server}"`, `url: "${location.origin}${base}"`);
      }
      return res;
    },
  });
})();
