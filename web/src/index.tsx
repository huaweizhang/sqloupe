import { render } from "solid-js/web";
import { App } from "./components/App";
import { initLanguage } from "./i18n";
import "./styles/tokens.css";
import "./styles/base.css";

initLanguage();

render(() => <App />, document.getElementById("root")!);
