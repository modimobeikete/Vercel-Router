import server from "./api/index.js";

const port = process.env.PORT || 8080; // Cloud Run 会自动注入 PORT
server.listen(port, "0.0.0.0", () => console.log(`listening on ${port}`));
