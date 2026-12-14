import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DOMParser, type Element, onWarningStopParsing } from "@xmldom/xmldom";
import { describe, expect, it } from "vitest";
import {
  RAW_MAIN_URL,
  REPOSITORY_ROOT,
  readManifestIconPath,
  readRepositoryText,
  XML_COMMENT_START,
} from "../test-support.js";
import { ENV_VARIABLE_NAMES, loadEnv } from "./env.js";

const TEMPLATE_PATH = "templates/better-unraid-mcp.xml";
const PROFILE_PATH = "ca_profile.xml";
const PUBLISHED_IMAGE = "ghcr.io/mswdev/better-unraid-mcp:latest";
const CONTAINER_PORT = "3000";
const HOST_PORT = "3737";
const DATA_FOLDER = "/data";
const HOST_APPDATA_PATH = "/mnt/user/appdata/better-unraid-mcp";
const SSH_KEY_PATH_VARIABLE = "UNRAID_SSH_KEY_PATH";
const OPTION_SEPARATOR = "|";
const CHECKED_CONFIG_TYPES = ["Port", "Path", "Variable"];
const TAILSCALE_PREFIX = "TAILSCALE_";
const TAILSCALE_ELEMENT_PREFIX = "Tailscale";
const XML_MIME_TYPE = "text/xml";
const XML_FILE_PATTERN = /\.xml$/i;
const GIT_CHECKOUT_REQUIRED =
  "This test lists the XML files git tracks, so it must run at the top of a git checkout of the repository";
const RAW_DESCRIPTION_PATTERN = /\bDescription\s*=\s*(["'])(?<text>.*?)\1/gs;
const RAW_PROSE_ELEMENT_PATTERN = /<(Overview|Requires)\b[^>]*>(?<text>.*?)<\/\1>/gs;
const PROSE_ELEMENT_NAMES = ["Overview", "Requires"];
const MARKUP_OR_BARE_AMPERSAND = /[<>[\]]|&(?!amp;)/;
const MALFORMED_XML_TEXT =
  /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\dA-Fa-f]+);)|\]\]>|[^\t\n\r\x20-\u{10FFFF}]/u;
const REQUIRED_HTTP_VARIABLES = ["UNRAID_API_URL", "UNRAID_API_KEY", "MCP_HTTP_BEARER_TOKEN"];
const SECRET_VARIABLES = ["UNRAID_API_KEY", "MCP_HTTP_BEARER_TOKEN", "UNRAID_SSH_PASSWORD"];
const VARIABLES_LEFT_OUT = [
  "MCP_TRANSPORT",
  "MCP_HTTP_PORT",
  "MCP_HTTP_HOST",
  "MCP_DATA_DIR",
  "MCP_HTTP_ALLOW_UNAUTHENTICATED",
];
const STARTER_PLACEHOLDERS = [
  "YOUR_",
  "Describe what users will find",
  "Explain what this container does",
  "URL to any",
  "Support this project",
  "container_name",
  "example-app",
  "example sample starter",
  "Internet access for first run",
  "Initial release",
  "Persistent config files",
  "HTTP port for the WebUI",
  "to run the container as",
];
const FIXED_CONTAINER_SETTINGS = [
  { element: "Network", value: "bridge" },
  { element: "Shell", value: "sh" },
  { element: "Privileged", value: "false" },
  { element: "Category", value: "AI: Tools:System" },
  { element: "MinVer", value: "7.2.0" },
  { element: "TailscaleStateDir", value: "/data/.tailscale_state" },
  { element: "TailscaleUserspaceNetworking", value: "true" },
  { element: "TailscaleHostname", value: "better-unraid-mcp" },
  { element: "TailscaleServe", value: "serve" },
  { element: "TailscaleServePort", value: CONTAINER_PORT },
  { element: "TailscaleServeTarget", value: "http://127.0.0.1" },
];
const VARIABLE_LAYOUT = [
  { target: "UNRAID_API_URL", display: "always" },
  { target: "UNRAID_API_KEY", display: "always" },
  { target: "MCP_HTTP_BEARER_TOKEN", display: "always" },
  { target: "MCP_PUBLIC_URL", display: "always" },
  { target: "MCP_READ_ONLY", display: "always" },
  { target: "UNRAID_SSH_HOST", display: "always" },
  { target: "UNRAID_SSH_USER", display: "always" },
  { target: "UNRAID_SSH_PASSWORD", display: "always" },
  { target: "UNRAID_ALLOW_SELF_SIGNED", display: "always" },
  { target: "MCP_HTTP_ALLOWED_HOSTS", display: "advanced" },
  { target: "MCP_HTTP_SESSIONS", display: "advanced" },
  { target: "MCP_METRICS_HISTORY", display: "advanced" },
  { target: "LOG_LEVEL", display: "advanced" },
  { target: "UNRAID_SSH_PORT", display: "advanced" },
  { target: "UNRAID_SSH_KEY_PATH", display: "advanced" },
  { target: "UNRAID_SSH_IDLE_SECONDS", display: "advanced" },
];
const PROFILE_DONATION_ELEMENTS = ["DonateLink", "DonateText"];
const EXTRA_DOCKER_ARGUMENT_ELEMENTS = ["ExtraParams", "PostArgs"];
const API_URL_SSL_SETTINGS = ["is No", "is Yes", "is Strict"];
const SSH_HOST_WARNINGS = ["root", "any file", "even in read-only mode", "any command"];
const PUBLIC_URL_EXAMPLE = "https://mcp.example.com/mcp";
const PUBLIC_URL_FOLDER_EXAMPLE = "https://example.com/unraid/mcp";
const REQUIRED_SOURCE = {
  UNRAID_API_URL: "https://unraid.invalid/graphql",
  UNRAID_API_KEY: "dummy-api-key",
};
const KNOWN_VARIABLE_NAMES: readonly string[] = ENV_VARIABLE_NAMES;
const SERVER_DEFAULTS: Record<string, unknown> = loadEnv(REQUIRED_SOURCE);

interface TemplateConfig {
  target: string;
  defaultValue: string;
  mode: string;
  type: string;
  display: string;
  description: string;
  isRequired: boolean;
  isMasked: boolean;
  value: string;
}

const runFile = promisify(execFile);
const STRICT_XML_PARSER = new DOMParser({ onError: onWarningStopParsing });

function parseXml(text: string): Element {
  const root = STRICT_XML_PARSER.parseFromString(text, XML_MIME_TYPE).documentElement;
  if (root === null) {
    throw new Error("The XML has no root element");
  }
  return root;
}

function readConfig(element: Element): TemplateConfig {
  return {
    target: element.getAttribute("Target") ?? "",
    defaultValue: element.getAttribute("Default") ?? "",
    mode: element.getAttribute("Mode") ?? "",
    type: element.getAttribute("Type") ?? "",
    display: element.getAttribute("Display") ?? "",
    description: element.getAttribute("Description") ?? "",
    isRequired: element.getAttribute("Required") === "true",
    isMasked: element.getAttribute("Mask") === "true",
    value: element.textContent ?? "",
  };
}

function readChildText(root: Element, tagName: string): string | undefined {
  return root.getElementsByTagName(tagName)[0]?.textContent ?? undefined;
}

function readOptions(config: TemplateConfig): string[] {
  return config.defaultValue.split(OPTION_SEPARATOR);
}

function readServerDefault(name: string): string | undefined {
  if (name in REQUIRED_SOURCE) {
    return undefined;
  }
  const value = SERVER_DEFAULTS[name];
  return value === undefined ? undefined : String(value);
}

function isTailscaleElement(name: string): boolean {
  return name.startsWith(TAILSCALE_ELEMENT_PREFIX);
}

function readRawProse(text: string): string[] {
  const matches = [
    ...text.matchAll(RAW_DESCRIPTION_PATTERN),
    ...text.matchAll(RAW_PROSE_ELEMENT_PATTERN),
  ];
  return matches.map((match) => match.groups?.text ?? "");
}

async function readCheckoutPrefix(cwd: string): Promise<string> {
  try {
    const { stdout } = await runFile("git", ["rev-parse", "--show-prefix"], { cwd });
    return stdout.trim();
  } catch (error) {
    throw new Error(GIT_CHECKOUT_REQUIRED, { cause: error });
  }
}

async function listTrackedXmlFiles(): Promise<string[]> {
  const cwd = fileURLToPath(REPOSITORY_ROOT);
  if ((await readCheckoutPrefix(cwd)) !== "") {
    throw new Error(GIT_CHECKOUT_REQUIRED);
  }
  const { stdout } = await runFile("git", ["ls-files", "-z"], { cwd });
  return stdout
    .split("\0")
    .filter((path) => XML_FILE_PATTERN.test(path))
    .sort();
}

const templateText = readRepositoryText(TEMPLATE_PATH);
const template = parseXml(templateText);
const configs = Array.from(template.getElementsByTagName("Config"), readConfig);
const variables = configs.filter((config) => config.type === "Variable");
const targets = variables.map((variable) => variable.target);
const variablesWithServerDefault = variables.filter(
  (variable) => readServerDefault(variable.target) !== undefined,
);
const variablesWithoutServerDefault = variables.filter(
  (variable) => readServerDefault(variable.target) === undefined,
);
const dropDowns = variables.filter((variable) => variable.defaultValue.includes(OPTION_SEPARATOR));
const optionalPaths = configs.filter((config) => config.type === "Path" && !config.isRequired);
const profile = parseXml(readRepositoryText(PROFILE_PATH));

function findVariable(name: string): TemplateConfig | undefined {
  return variables.find((variable) => variable.target === name);
}

describe("Community Applications template fields", () => {
  it("spells every field type the way these checks read it", () => {
    const uncheckedTypes = configs
      .map((config) => config.type)
      .filter((type) => !CHECKED_CONFIG_TYPES.includes(type));

    expect(uncheckedTypes).toEqual([]);
  });

  it("defines each variable once", () => {
    const repeatedTargets = targets.filter((target, index) => targets.indexOf(target) !== index);

    expect(repeatedTargets).toEqual([]);
  });

  it.each(optionalPaths)(
    "leaves the optional $target path empty, so nothing is mounted unless the user maps it",
    (path) => {
      expect(path.defaultValue).toBe("");
      expect(path.value).toBe("");
    },
  );
});

describe("Community Applications template variables", () => {
  it("names only variables the server's environment schema knows", () => {
    const unknownTargets = targets.filter((target) => !KNOWN_VARIABLE_NAMES.includes(target));

    expect(unknownTargets).toEqual([]);
  });

  it.each(REQUIRED_HTTP_VARIABLES)("offers %s as a required field", (name) => {
    const variable = findVariable(name);

    expect(variable?.isRequired).toBe(true);
  });

  it.each(SECRET_VARIABLES)("masks %s", (name) => {
    const variable = findVariable(name);

    expect(variable?.isMasked).toBe(true);
  });

  it.each(variablesWithServerDefault)("starts $target at the server's own default", (variable) => {
    const serverDefault = readServerDefault(variable.target);

    expect(readOptions(variable)[0]).toBe(serverDefault);
    expect(variable.value).toBe(serverDefault);
  });

  it.each(variablesWithoutServerDefault)("leaves $target empty, as the server does", (variable) => {
    expect(variable.defaultValue).toBe("");
    expect(variable.value).toBe("");
  });

  it.each(dropDowns)("offers only values the server accepts for $target", (variable) => {
    const options = readOptions(variable);

    for (const option of options) {
      expect(() => loadEnv({ ...REQUIRED_SOURCE, [variable.target]: option })).not.toThrow();
    }
  });

  it("leaves every TAILSCALE_ variable to Unraid's Tailscale option", () => {
    const tailscaleTargets = targets.filter((target) => target.startsWith(TAILSCALE_PREFIX));

    expect(tailscaleTargets).toEqual([]);
  });

  it.each(VARIABLES_LEFT_OUT)("does not offer %s", (name) => {
    expect(targets).not.toContain(name);
  });
});

describe("Community Applications template container", () => {
  it("pulls the published image", () => {
    expect(readChildText(template, "Repository")).toBe(PUBLISHED_IMAGE);
  });

  it("has no WebUI link, because the server has no web page", () => {
    expect(readChildText(template, "WebUI") ?? "").toBe("");
  });

  it("publishes only container port 3000 over TCP", () => {
    const ports = configs.filter((config) => config.type === "Port");

    expect(ports.map((port) => [port.target, port.mode])).toEqual([[CONTAINER_PORT, "tcp"]]);
  });

  it("maps the /data folder read-write to the app's appdata folder", () => {
    const dataFolder = configs.find(
      (config) => config.type === "Path" && config.target === DATA_FOLDER,
    );

    expect(dataFolder?.mode).toBe("rw");
    expect([dataFolder?.defaultValue, dataFolder?.value]).toEqual([
      HOST_APPDATA_PATH,
      HOST_APPDATA_PATH,
    ]);
  });

  it("maps the SSH key file read-only where the key path field says it is", () => {
    const keyPath = findVariable(SSH_KEY_PATH_VARIABLE);

    const [keyFile, ...otherReadOnlyPaths] = configs.filter(
      (config) => config.type === "Path" && config.mode === "ro",
    );

    expect(otherReadOnlyPaths).toEqual([]);
    expect(keyFile).toBeDefined();
    expect(keyPath?.description).toContain(keyFile?.target);
  });
});

describe("Community Applications download addresses", () => {
  it.each([
    { file: TEMPLATE_PATH, root: template },
    { file: PROFILE_PATH, root: profile },
  ])("points the icon in $file at the manifest icon on the main branch", ({ root }) => {
    expect(readChildText(root, "Icon")).toBe(`${RAW_MAIN_URL}${readManifestIconPath()}`);
  });

  it("points TemplateURL at this template on the main branch", () => {
    expect(readChildText(template, "TemplateURL")).toBe(`${RAW_MAIN_URL}${TEMPLATE_PATH}`);
  });
});

describe("Community Applications template settings", () => {
  it.each(FIXED_CONTAINER_SETTINGS)("sets $element to $value", ({ element, value }) => {
    expect(readChildText(template, element)).toBe(value);
  });

  it("shows the everyday variables first and the rest in the advanced view, in order", () => {
    const layout = variables.map(({ target, display }) => ({ target, display }));

    expect(layout).toEqual(VARIABLE_LAYOUT);
  });

  it("suggests host port 3737 rather than 3000, which many other apps use", () => {
    const [port] = configs.filter((config) => config.type === "Port");

    expect([port?.defaultValue, port?.value]).toEqual([HOST_PORT, HOST_PORT]);
  });

  it.each(EXTRA_DOCKER_ARGUMENT_ELEMENTS)("passes no extra docker arguments in %s", (element) => {
    expect(readChildText(template, element) ?? "").toBe("");
  });

  it("sets no Tailscale element beyond the ones it pins", () => {
    const pinnedElements = FIXED_CONTAINER_SETTINGS.map(({ element }) => element);

    const tailscaleElements = Array.from(
      template.getElementsByTagName("*"),
      (element) => element.tagName,
    ).filter(isTailscaleElement);

    expect(tailscaleElements.sort()).toEqual(pinnedElements.filter(isTailscaleElement).sort());
  });

  it("never switches Tailscale on", () => {
    expect(readChildText(template, "TailscaleEnabled")).toBeUndefined();
  });
});

describe("Community Applications template text", () => {
  it("finds a raw description for every field", () => {
    const rawDescriptions = Array.from(templateText.matchAll(RAW_DESCRIPTION_PATTERN));

    expect(rawDescriptions).toHaveLength(configs.length);
  });

  it("keeps markup and bare ampersands out of descriptions, the overview and the requirements", () => {
    const offendingProse = readRawProse(templateText).filter((prose) =>
      MARKUP_OR_BARE_AMPERSAND.test(prose),
    );

    expect(offendingProse).toEqual([]);
  });

  it.each([TEMPLATE_PATH, PROFILE_PATH])("leaves no starter placeholder text in %s", (path) => {
    const text = readRepositoryText(path);

    const placeholders = STARTER_PLACEHOLDERS.filter((placeholder) => text.includes(placeholder));

    expect(placeholders).toEqual([]);
  });
});

describe("Community Applications field descriptions", () => {
  it.each(API_URL_SSL_SETTINGS)(
    "tells users whose Use SSL/TLS %s which API URL to use",
    (setting) => {
      expect(findVariable("UNRAID_API_URL")?.description).toContain(setting);
    },
  );

  it.each(SSH_HOST_WARNINGS)(
    "says in the SSH host description what turning SSH on allows: %s",
    (warning) => {
      expect(findVariable("UNRAID_SSH_HOST")?.description).toContain(warning);
    },
  );

  it("gives a public URL example the server accepts and a folder example it refuses", () => {
    const description = findVariable("MCP_PUBLIC_URL")?.description;

    expect(description).toContain(PUBLIC_URL_EXAMPLE);
    expect(description).toContain(PUBLIC_URL_FOLDER_EXAMPLE);
    expect(() => loadEnv({ ...REQUIRED_SOURCE, MCP_PUBLIC_URL: PUBLIC_URL_EXAMPLE })).not.toThrow();
    expect(() =>
      loadEnv({ ...REQUIRED_SOURCE, MCP_PUBLIC_URL: PUBLIC_URL_FOLDER_EXAMPLE }),
    ).toThrow();
  });
});

describe("Community Applications template overview", () => {
  it("has an overview", () => {
    expect(readChildText(template, "Overview") ?? "").toMatch(/\S/);
  });

  it("finds the raw text of every overview and requirements element", () => {
    const rawProseElements = Array.from(templateText.matchAll(RAW_PROSE_ELEMENT_PATTERN));
    const proseElements = PROSE_ELEMENT_NAMES.flatMap((name) =>
      Array.from(template.getElementsByTagName(name)),
    );

    expect(rawProseElements).toHaveLength(proseElements.length);
  });
});

describe("Community Applications repository files", () => {
  it("gives the maintainer profile a non-empty Profile", () => {
    expect(readChildText(profile, "Profile") ?? "").toMatch(/\S/);
  });

  it.each(PROFILE_DONATION_ELEMENTS)("gives the maintainer profile no %s", (element) => {
    expect(profile.getElementsByTagName(element)).toHaveLength(0);
  });

  it("tracks no XML file besides the template and the profile", async () => {
    const trackedXmlFiles = await listTrackedXmlFiles();

    expect(trackedXmlFiles).toEqual([PROFILE_PATH, TEMPLATE_PATH]);
  });

  it.each([TEMPLATE_PATH, PROFILE_PATH])("keeps comments out of %s", (path) => {
    expect(readRepositoryText(path)).not.toContain(XML_COMMENT_START);
  });

  it.each([TEMPLATE_PATH, PROFILE_PATH])("keeps %s well-formed for Unraid's XML loader", (path) => {
    expect(MALFORMED_XML_TEXT.test(readRepositoryText(path))).toBe(false);
  });
});
