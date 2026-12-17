import {
  CameraIcon,
  DotsThreeVerticalIcon,
  // KeyIcon, // TODO: re-enable when SSH access ships
  // KeyReturnIcon, // TODO: re-enable when SSH access ships
  PlayIcon,
  PlugIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
} from "@phosphor-icons/react"
import {
  Badge,
  Button,
  Checkbox,
  cn,
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
  TableCell,
} from "@superserve/ui"
import type { HTMLMotionProps } from "motion/react"
import Link from "next/link"
import { useRouter } from "next/navigation"

import { AnimatedTableRow } from "@/components/animated-table-row"
import type { SandboxListItem } from "@/lib/api/types"
import {
  isSandboxTransitioning,
  STATUS_BADGE_VARIANT,
  STATUS_LABEL,
} from "@/lib/sandbox-utils"

interface SandboxTableRowProps extends HTMLMotionProps<"tr"> {
  sandbox: SandboxListItem
  selected: boolean
  onToggle: () => void
  onConnect: () => void
  onDelete: () => void
  onPause: () => void
  onResume: () => void
  onOpenTerminal: () => void
  onTakeSnapshot: () => void
}

export function SandboxTableRow({
  sandbox,
  selected,
  onToggle,
  onConnect,
  onDelete,
  onPause,
  onResume,
  onOpenTerminal,
  onTakeSnapshot,
  className,
  ...rest
}: SandboxTableRowProps) {
  const router = useRouter()
  const isTransitioning = isSandboxTransitioning(sandbox.status)

  return (
    <AnimatedTableRow
      className={cn("cursor-pointer", className)}
      onClick={() => router.push(`/sandboxes/${sandbox.id}/`)}
      {...rest}
    >
      <TableCell className="pr-0" onClick={(e) => e.stopPropagation()}>
        <Checkbox
          checked={selected}
          onCheckedChange={onToggle}
          aria-label={`Select ${sandbox.name}`}
        />
      </TableCell>
      <TableCell className="font-mono text-foreground/80">
        <Link
          href={`/sandboxes/${sandbox.id}/`}
          onClick={(e) => e.stopPropagation()}
          onAuxClick={(e) => e.stopPropagation()}
          className="hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none"
        >
          {sandbox.name}
        </Link>
      </TableCell>
      <TableCell>
        <Badge variant={STATUS_BADGE_VARIANT[sandbox.status]} dot>
          {STATUS_LABEL[sandbox.status]}
        </Badge>
      </TableCell>
      {/* <TableCell className="text-foreground/80">
        {sandbox.snapshot_id ? `${sandbox.snapshot_id.slice(0, 8)}...` : "-"}
      </TableCell> */}
      <TableCell className="font-mono text-xs whitespace-nowrap text-muted tabular-nums">
        {sandbox.vcpu_count}
        {sandbox.vcpu_max != null && `–${sandbox.vcpu_max}`}CPU |{" "}
        {sandbox.memory_max_mib != null && sandbox.memory_current_mib != null
          ? `${sandbox.memory_current_mib} of `
          : ""}
        {sandbox.memory_mib}
        {sandbox.memory_max_mib != null && `–${sandbox.memory_max_mib}`}MB
      </TableCell>
      <TableCell onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-end gap-1">
          <Button
            variant="outline"
            size="sm"
            className="text-xs"
            onClick={onConnect}
          >
            <PlugIcon className="size-3.5" weight="light" />
            Connect
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="w-20 text-xs"
            disabled={
              sandbox.status !== "active" && sandbox.status !== "paused"
            }
            onClick={() => {
              if (sandbox.status === "active") {
                onPause()
              } else if (sandbox.status === "paused") {
                onResume()
              }
            }}
          >
            {sandbox.status === "active" ? (
              <>
                <StopIcon className="size-3" weight="light" />
                Stop
              </>
            ) : sandbox.status === "paused" ? (
              <>
                <PlayIcon className="size-3" weight="light" />
                Start
              </>
            ) : (
              <span>
                {STATUS_LABEL[sandbox.status]}
                {isTransitioning ? "…" : ""}
              </span>
            )}
          </Button>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Sandbox actions"
                />
              }
            >
              <DotsThreeVerticalIcon className="size-4" weight="bold" />
            </MenuTrigger>
            <MenuPopup>
              <MenuItem
                disabled={sandbox.status !== "active"}
                onClick={() => {
                  onOpenTerminal()
                  router.push(`/sandboxes/${sandbox.id}/terminal/`)
                }}
              >
                <TerminalIcon className="size-4" weight="light" />
                Open Terminal
              </MenuItem>
              <MenuItem
                disabled={
                  sandbox.status !== "active" && sandbox.status !== "paused"
                }
                onClick={onTakeSnapshot}
              >
                <CameraIcon className="size-4" weight="light" />
                Take snapshot
              </MenuItem>
              {/* TODO: re-enable when SSH access ships
              <MenuItem disabled={isFailed}>
                <KeyIcon className="size-4" weight="light" />
                Create SSH Access
              </MenuItem>
              <MenuItem disabled={isFailed}>
                <KeyReturnIcon className="size-4" weight="light" />
                Remove SSH Access
              </MenuItem>
              */}
              <MenuSeparator />
              <MenuItem
                className="text-destructive hover:text-destructive"
                onClick={onDelete}
              >
                <TrashIcon className="size-4" weight="light" />
                Delete
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </TableCell>
    </AnimatedTableRow>
  )
}
