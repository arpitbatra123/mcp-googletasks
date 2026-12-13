import assert from "node:assert/strict";
import { google } from "googleapis";

const root = { id: "root", title: "Root", status: "needsAction", position: "0001" };
const child = { id: "child", title: "Child", status: "needsAction", parent: "root", position: "0002" };
google.tasks = () => ({
  tasks: {
    list: async ({ tasklist, pageToken }) => {
      assert.equal(tasklist, "list");
      return { data: pageToken ? { items: [child] } : { items: [root], nextPageToken: "next" } };
    },
    get: async ({ tasklist, task }) => {
      assert.equal(tasklist, "list");
      assert.equal(task, "child");
      return { data: child };
    },
    insert: async ({ tasklist, requestBody, parent, previous }) => {
      assert.equal(tasklist, "list");
      assert.equal(requestBody.status, "needsAction");
      assert.ok(!("parent" in requestBody) && !("previous" in requestBody) && !("position" in requestBody));
      if (requestBody.title === "New child") {
        assert.equal(parent, "root");
        assert.equal(previous, "child");
      } else {
        assert.equal(requestBody.title, "New root");
        assert.equal(parent, undefined);
        assert.equal(previous, undefined);
      }
      return { data: { id: "new", ...requestBody, parent, position: previous ? "0003" : "0000" } };
    },
    move: async ({ tasklist, task, parent, previous }) => {
      assert.equal(tasklist, "list");
      assert.equal(task, "child");
      if (parent !== undefined) {
        assert.equal(parent, "newroot");
        assert.equal(previous, "newsibling");
      } else {
        assert.equal(previous, undefined);
      }
      return { data: { ...child, parent, position: previous ? "0003" : "0000" } };
    },
  },
});
