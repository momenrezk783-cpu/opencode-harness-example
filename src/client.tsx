import {
  Badge,
  Button,
  Empty,
  InputArea,
  PoweredByCloudflare,
  Surface,
  Text
} from "@cloudflare/kumo";
import {
  BrainIcon,
  CheckCircleIcon,
  CodeIcon,
  FilePlusIcon,
  GearIcon,
  GitBranchIcon,
  InfoIcon,
  ListBullets as ListIcon,
  Moon as MoonIcon,
  PaperPlaneRight as PaperPlaneRightIcon,
  Plus as PlusIcon,
  Stop as StopIcon,
  Sun as SunIcon,
  XCircle as XCircleIcon
} from "@phosphor-icons/react";
import { code } from "@streamdown/code";
import type { OpenCodeMessage } from "agents/harness/opencode";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Streamdown } from "streamdown";
import {
  partTexts,
  useOpenCodeSession,
  type LiveText
} from "./use-opencode-session";
import type { ModelSelectionPolicy } from "./model-router";
import { FileDropzone } from "./FileUpload";
import "./styles.css";

const OBJECT_KEY = "opencode-harness-object";
const SESSION_KEY = "opencode-harness-session";
const ROOT_SESSION = "ses_root";
const MODEL = "@cf/zai-org/glm-4.7-flash";