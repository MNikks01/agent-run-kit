import { expect, test, type APIRequestContext } from "@playwright/test";

// An agent run reaches an approval gate through the API; a person approves it in the browser.
const API = process.env.API_URL ?? "http://localhost:3000";
const KEY = process.env.E2E_API_KEY ?? "";
const auth = { authorization: `Bearer ${KEY}` };

async function gatedRun(request: APIRequestContext): Promise<number> {
  const created = await request.post(`${API}/v1/runs`, {
    headers: auth,
    data: { title: `e2e ${Date.now()}`, agent: "e2e", plan: [{ id: "pay", title: "Pay the invoice" }] },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: number };
  const appended = await request.post(`${API}/v1/runs/${id}/events`, {
    headers: auth,
    data: {
      events: [
        { type: "step.started", stepId: "pay" },
        { type: "approval.requested", stepId: "pay", title: "Pay ₹1,200 to Acme", risk: "high" },
      ],
    },
  });
  expect(appended.status()).toBe(200);
  return id;
}

test.skip(!KEY, "E2E_API_KEY is not set");

test("a person approves a gated step and the timeline records it", async ({ page, request }) => {
  const id = await gatedRun(request);
  await page.goto(`/runs/${id}`);
  await expect(page.getByText("waiting approval").first()).toBeVisible();
  await expect(page.getByText("Pay ₹1,200 to Acme")).toBeVisible();

  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("approved").first()).toBeVisible();

  const verify = await request.get(`${API}/v1/runs/${id}/verify`, { headers: auth });
  expect(await verify.json()).toMatchObject({ valid: true });
});

test("the runs list filters to runs waiting on a person", async ({ page, request }) => {
  const id = await gatedRun(request);
  await page.goto("/?status=waiting_approval");
  await expect(page.locator(`a[href="/runs/${id}"]`).first()).toBeVisible();
});
