"use strict";

const http = require("node:http");

const port = Number(process.env.PORT ?? 3000);
http.createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ status: "ok", service: "aks-vsix-acceptance-app", path: request.url }));
}).listen(port, "0.0.0.0", () => console.log(`Acceptance app listening on ${port}`));
