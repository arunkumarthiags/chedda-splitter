import { useSyncExternalStore } from "react";
import { Palette as PaletteIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { getAppearance, subscribeAppearance, updateAppearance, type Mode, type Palette } from "@/lib/appearance";

export function ThemeToggle() {
  const { mode, palette } = useSyncExternalStore(subscribeAppearance, getAppearance);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Appearance" title="Appearance" data-testid="button-theme-toggle">
          <PaletteIcon className="h-5 w-5" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="appearance-menu w-52">
        <DropdownMenuLabel>Display</DropdownMenuLabel>
        <DropdownMenuRadioGroup aria-label="Display" value={mode} onValueChange={value => updateAppearance({ mode: value as Mode })}>
          <DropdownMenuRadioItem value="system">Use device setting</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Palette</DropdownMenuLabel>
        <DropdownMenuRadioGroup aria-label="Palette" value={palette} onValueChange={value => updateAppearance({ palette: value as Palette })}>
          <DropdownMenuRadioItem value="seasonal">Follow the season</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="holiday">Holiday</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="everyday">Everyday</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
