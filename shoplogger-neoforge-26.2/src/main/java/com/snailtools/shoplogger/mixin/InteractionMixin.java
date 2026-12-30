package com.snailtools.shoplogger.mixin;

import com.snailtools.shoplogger.ShopAutoScanner;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.component.DataComponents;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.decoration.ArmorStand;
import net.minecraft.world.entity.decoration.ItemFrame;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.EntityHitResult;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/**
 * Tells the auto-scanner whenever the player does something that might open
 * a container screen of its own, so it can step aside first — see
 * ShopAutoScanner.onPlayerMayOpenScreen(). Only interactions that can
 * plausibly open a screen count: releasing a silent open for no reason would
 * pop that shop's screen up in the player's face instead of hiding it.
 *
 * Hooked here on MultiPlayerGameMode rather than through Fabric/NeoForge
 * events so the same file works in every tree. The scanner's own silent
 * useItemOn() call also passes through here and is ignored via
 * isSelfInteracting().
 */
@Mixin(MultiPlayerGameMode.class)
public abstract class InteractionMixin {

	@Inject(method = "useItemOn", at = @At("HEAD"))
	private void shoplogger$onUseItemOn(LocalPlayer player, InteractionHand hand, BlockHitResult hit, CallbackInfoReturnable<InteractionResult> cir) {
		// the storage scanner's own silent click isn't yours
		if (com.snailtools.shoplogger.storage.StorageScanner.isSelfInteracting()) return;
		// an add-on's own silent click (SilentScreenCoordinator.runSelf) isn't yours either
		if (com.snailtools.shoplogger.SilentScreenCoordinator.isSelfInteracting()) return;
		var level = player.level();
		var pos = hit.getBlockPos();
		// My storage: an indexed container (or your ender chest) you opened yourself
		if (!ShopAutoScanner.getInstance().isSelfInteracting()) {
			com.snailtools.shoplogger.storage.StorageTracker.onUse(pos);
			// RentARare / Tool Library: opening a lit-up barrel turns the highlight off
			com.snailtools.shoplogger.library.LibraryHighlight.onUse(pos);
			// ...and a registered barrel you open is reported as you close it (LibraryReports)
			com.snailtools.shoplogger.library.LibraryReports.onUse(pos);
			// the Golden Shell: a chest by your gold beam
			com.snailtools.shoplogger.hunt.HuntClient.onUse(net.minecraft.client.Minecraft.getInstance(), pos);
		}
		// A block entity covers chests, barrels, shulkers, furnaces, hoppers and
		// signs (plugin shop/menu GUIs); a menu provider covers crafting tables,
		// anvils, looms etc., which have no block entity.
		if (level.getBlockEntity(pos) != null || level.getBlockState(pos).getMenuProvider(level, pos) != null) {
			ShopAutoScanner.getInstance().onPlayerMayOpenScreen();
			com.snailtools.shoplogger.storage.StorageScanner.getInstance().onPlayerMayOpenScreen();
		}
	}

	@Inject(method = "interact", at = @At("HEAD"))
	private void shoplogger$onInteract(Player player, Entity target, EntityHitResult hit, InteractionHand hand, CallbackInfoReturnable<InteractionResult> cir) {
		// Villagers, NPCs (plugin shop menus), donkeys, chest boats/minecarts...
		// Item frames and armor stands are clicked constantly around shops and
		// never open a container.
		if (target instanceof ItemFrame || target instanceof ArmorStand) return;
		ShopAutoScanner.getInstance().onPlayerMayOpenScreen();
		com.snailtools.shoplogger.storage.StorageScanner.getInstance().onPlayerMayOpenScreen();
	}

	@Inject(method = "useItem", at = @At("HEAD"))
	private void shoplogger$onUseItem(Player player, InteractionHand hand, CallbackInfoReturnable<InteractionResult> cir) {
		// Server menu items (compasses, stars...) are custom-named; ordinary
		// items like food or pearls never open a container.
		if (player.getItemInHand(hand).has(DataComponents.CUSTOM_NAME)) {
			ShopAutoScanner.getInstance().onPlayerMayOpenScreen();
			com.snailtools.shoplogger.storage.StorageScanner.getInstance().onPlayerMayOpenScreen();
		}
	}
}
