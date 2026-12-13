import { LLMOptions } from "../../index.js";

import Ollama from "./Ollama.js";

class Msty extends Ollama {
  static providerName = "msty";
  static defaultOptions: Partial<LLMOptions> = {
    apiBase: "http://localhost:10000",
    model: "qwen2.5-coder:1.5b",
  };
}

export default Msty;
