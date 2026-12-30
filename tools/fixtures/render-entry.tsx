/**
 * Entry for tools/test-nutrition-page.cjs: renders the real pages to HTML (on the server, no
 * browser) with a stand-in for the data store, so what the page shows can be checked.
 */
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import Nutrition from "../../src/pages/Nutrition";
import Dashboard from "../../src/pages/Dashboard";
import { state } from "./store-stub";

export function render(page: "nutrition" | "dashboard", data: unknown): string {
  state.data = data;
  const Page = page === "nutrition" ? Nutrition : Dashboard;
  return renderToString(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
  );
}
