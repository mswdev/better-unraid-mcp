import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { GraphQLExecutor } from "../../../graphql/client.js";
import type { DockerContainerListQuery } from "../../../types/unraid/graphql.js";
import { DOCKER_UNAVAILABLE } from "../../_shared/errors/require-service.js";
import { captureToolConfig, firstText, throwingExecutor } from "../../_shared/test-support.js";
import { createDockerContainerListHandler, registerDockerContainerList } from "./container-list.js";

/** A full-length container id (server prefix + 64 hex chars), as the API returns it. */
const PLEX_ID = "srv:4f9a2c7e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b1d3f5a";

const data = {
  docker: {
    containers: [
      {
        id: PLEX_ID,
        names: ["/plex"],
        image: "linuxserver/plex",
        state: "RUNNING",
        status: "Up 2 days",
        autoStart: true,
        isUpdateAvailable: true,
      },
      {
        id: "srv:def",
        names: ["/sonarr"],
        image: "linuxserver/sonarr",
        state: "EXITED",
        status: "Exited (0)",
        autoStart: false,
        isUpdateAvailable: false,
      },
    ],
  },
} satisfies DockerContainerListQuery;

function fakeExecutor(result: DockerContainerListQuery): GraphQLExecutor {
  return { execute: async () => result as never };
}

describe("docker_container_list handler", () => {
  it("returns detailed JSON with containers and data_age_ms", async () => {
    const result = await createDockerContainerListHandler(fakeExecutor(data))({
      response_format: "detailed",
    });

    const parsed = JSON.parse(firstText(result)) as { containers: unknown[]; data_age_ms: number };
    expect(parsed.containers).toHaveLength(data.docker.containers.length);
    expect(parsed.data_age_ms).toBe(0);
  });

  it("summarizes each container by stripped name, state and image", async () => {
    const result = await createDockerContainerListHandler(fakeExecutor(data))({
      response_format: "concise",
    });

    // Name is slash-stripped: the container's line starts with "plex", not "/plex".
    // (A bare /\/plex/ would wrongly match the image "linuxserver/plex" too.)
    expect(firstText(result)).toMatch(/^plex /m);
    expect(firstText(result)).not.toMatch(/^\/plex/m);
    expect(firstText(result)).toMatch(/RUNNING/);
    expect(firstText(result)).toMatch(/linuxserver\/plex/);
    expect(firstText(result)).toMatch(/update available/i);
  });

  it("ends each concise line with the full container id", async () => {
    const handler = createDockerContainerListHandler(fakeExecutor(data));

    const result = await handler({ response_format: "concise" });

    expect(firstText(result).split("\n")).toEqual([
      `plex — RUNNING — linuxserver/plex — ⬆ update available [id: ${PLEX_ID}]`,
      "sonarr — EXITED — linuxserver/sonarr [id: srv:def]",
    ]);
  });

  it("filters by case-insensitive name substring on the stripped name", async () => {
    const result = await createDockerContainerListHandler(fakeExecutor(data))({
      response_format: "concise",
      name: "SON",
    });

    expect(firstText(result)).toMatch(/sonarr/);
    expect(firstText(result)).not.toMatch(/plex/);
  });

  it("reports when there are no containers", async () => {
    const result = await createDockerContainerListHandler(
      fakeExecutor({ docker: { containers: [] } }),
    )({ response_format: "concise" });

    expect(firstText(result)).toMatch(/No Docker containers/);
  });

  it("returns an error result when the client throws", async () => {
    const result = await createDockerContainerListHandler(throwingExecutor("unauthorized"))({
      response_format: "concise",
    });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/Failed to fetch Docker containers/);
    expect(firstText(result)).toMatch(/unauthorized/);
  });
});

describe("docker_container_list handler when the Docker service is unavailable", () => {
  it("reports that the API returned no Docker data", async () => {
    const handler = createDockerContainerListHandler(fakeExecutor({ docker: null }));

    const result = await handler({ response_format: "concise" });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain(DOCKER_UNAVAILABLE);
  });
});

describe("docker_container_list outputSchema", () => {
  function declaredOutputSchema(): z.ZodType {
    const config = captureToolConfig((server) =>
      registerDockerContainerList(server, fakeExecutor(data)),
    );
    return config.outputSchema as z.ZodType;
  }

  it("validates structuredContent with populated, null-update, and empty container lists", async () => {
    const outputSchema = declaredOutputSchema();
    const nullableUpdate: DockerContainerListQuery = {
      docker: {
        containers: [{ ...data.docker.containers[0], isUpdateAvailable: null }],
      },
    };
    const empty: DockerContainerListQuery = { docker: { containers: [] } };

    const populatedResult = await createDockerContainerListHandler(fakeExecutor(data))({
      response_format: "concise",
    });
    const nullableResult = await createDockerContainerListHandler(fakeExecutor(nullableUpdate))({
      response_format: "detailed",
    });
    const emptyResult = await createDockerContainerListHandler(fakeExecutor(empty))({
      response_format: "concise",
    });

    expect(outputSchema.safeParse(populatedResult.structuredContent).success).toBe(true);
    expect(outputSchema.safeParse(nullableResult.structuredContent).success).toBe(true);
    expect(outputSchema.safeParse(emptyResult.structuredContent).success).toBe(true);
  });

  it("rejects container entries missing required id or names", () => {
    const outputSchema = declaredOutputSchema();
    const { id: _dropped, ...withoutId } = data.docker.containers[0];

    expect(outputSchema.safeParse({ containers: [withoutId], data_age_ms: 0 }).success).toBe(false);
    expect(
      outputSchema.safeParse({
        containers: [{ ...data.docker.containers[0], names: "not-an-array" }],
        data_age_ms: 0,
      }).success,
    ).toBe(false);
  });
});
