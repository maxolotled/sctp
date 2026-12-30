package com.snailtools.shoplogger.mixin;

import com.snailtools.shoplogger.ShopAutoScanner;
import com.snailtools.shoplogger.ShopScanner;
import com.snailtools.shoplogger.SilentScreenCoordinator;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.network.protocol.game.ClientboundContainerSetContentPacket;
import net.minecraft.network.protocol.game.ClientboundContainerSetSlotPacket;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Two hooks:
 *  1. Redirect the Minecraft#setScreenAndShow(...) call inside onOpenScreen so
 *     that, when SilentScreenCoordinator has a listener armed, the container
 *     GUI is simply never shown (the container menu still gets created/
 *     assigned normally by vanilla code before this call, so slot data still
 *     syncs).
 *  2. After the full inventory sync packet for that screen has been applied,
 *     hand control to the armed listener to read the now-populated slots and
 *     close the (invisible) menu again.
 *
 * Manual/player-initiated container opens are completely unaffected — the
 * redirect only triggers while SilentScreenCoordinator.isArmed() is true,
 * which is only ever set right before *we* trigger a silent interaction.
 */
@Mixin(ClientPacketListener.class)
public abstract class ClientPlayNetworkHandlerMixin {

	@Inject(method = "handleContainerContent", at = @At("TAIL"))
	private void shoplogger$onInventorySynced(ClientboundContainerSetContentPacket packet, CallbackInfo ci) {
		ShopScanner.onContainerContent(packet.containerId()); // a shop the player opened themselves
		com.snailtools.shoplogger.storage.StorageTracker.onContent(packet.containerId()); // one of your own containers
		com.snailtools.shoplogger.library.LibraryReports.onContent(packet.containerId()); // a RentARare / Tool Library barrel you opened
		if (!SilentScreenCoordinator.isArmed()) com.snailtools.shoplogger.hunt.HuntClient.onContainerOpened(net.minecraft.client.Minecraft.getInstance(), packet.containerId()); // a hunter's prize chest
		if (SilentScreenCoordinator.isArmed()) {
			SilentScreenCoordinator.onInventorySynced(packet.containerId(), (ClientPacketListener) (Object) this);
		}
	}

	// The server says a block changed (broken, placed, replaced): My storage hears about its containers' spots.
	// At TAIL the handler has moved over to the game thread already.
	@Inject(method = "handleBlockUpdate", at = @At("TAIL"))
	private void shoplogger$onBlockUpdate(net.minecraft.network.protocol.game.ClientboundBlockUpdatePacket packet, CallbackInfo ci) {
		com.snailtools.shoplogger.storage.StorageScanner.onBlockChanged(packet.getPos(), packet.getBlockState());
	}

	// ...and many blocks of one chunk section at once (explosions, big edits)
	@Inject(method = "handleChunkBlocksUpdate", at = @At("TAIL"))
	private void shoplogger$onSectionBlocksUpdate(net.minecraft.network.protocol.game.ClientboundSectionBlocksUpdatePacket packet, CallbackInfo ci) {
		packet.runUpdates((pos, state) -> com.snailtools.shoplogger.storage.StorageScanner.onBlockChanged(pos.immutable(), state));
	}

	// A slot of an open container changed: a shop the player is buying from rescans (see ShopScanner#rescanForBuys)
	@Inject(method = "handleContainerSetSlot", at = @At("TAIL"))
	private void shoplogger$onSlotSet(ClientboundContainerSetSlotPacket packet, CallbackInfo ci) {
		ShopScanner.onSlotChanged(packet.getContainerId());
		com.snailtools.shoplogger.storage.StorageTracker.onSlotChanged(packet.getContainerId());
		com.snailtools.shoplogger.library.LibraryReports.onSlotChanged(packet.getContainerId());
	}

	// Commands open server GUIs all the time (/ah, /menu, /shop...) — let the
	// auto-scanner step aside first, same as InteractionMixin. Harmless for
	// the mod's own commands: onPlayerMayOpenScreen() only acts when the
	// scanner itself is armed and isn't mid-result.
	@Inject(method = "sendCommand", at = @At("HEAD"))
	private void shoplogger$onSendCommand(String command, CallbackInfo ci) {
		ShopAutoScanner.getInstance().onPlayerMayOpenScreen();
		com.snailtools.shoplogger.storage.StorageScanner.getInstance().onPlayerMayOpenScreen();
		com.snailtools.shoplogger.library.LibraryReports.onCommand();
	}

	@Inject(method = "sendUnattendedCommand", at = @At("HEAD"))
	private void shoplogger$onSendUnattendedCommand(String command, Screen screen, CallbackInfo ci) {
		ShopAutoScanner.getInstance().onPlayerMayOpenScreen();
	}
}
